import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, HelpTip, Screen, FinancialFlow, supportsFinancialFlow, Sheet, TextField } from "../../design-system";
import { navigate } from "../../lib/router";
import {
  adoptCostBase,
  authorizeMonthlyClose,
  loadAdoptedCostBases,
  loadCloseCore,
  loadHistoricalFinancialAdjustments,
  loadUndatedPaymentDateConfirmations,
  loadSettlementCloseEvidence,
  loadCloseReconciliation,
  loadCloseAdjustmentsForStore,
  loadStoreProfitDistributions,
  loadLatestClose,
  loadOrderPaymentsDocs,
  watchCloseEvidence,
  confirmUndatedPaymentDate,
  saveCloseReconciliation,
  saveStatementImport,
} from "../../app/firebase/firestoreData";
import { StatementImportDialog } from "./StatementImportDialog";
import {
  closeReconciliationDocId,
  reconcileCollections,
  type CloseReconciliationDoc,
  type PersonalCardCharge,
  type PriorDistributionTransfer,
} from "../../lib/collectionReconciliation";
import type { PointOperation } from "../../types";
import type { ProfitDistributionDoc } from "../../lib/profitDistribution";
import { parseAmount } from "../../lib/money";
import { uid } from "../../lib/ids";
import { formatDate, todayIso } from "../../lib/dates";
import { cdmxMonthKey, cdmxToday, monthlyClose, type CloseMonth, type CloseContribution } from "../../lib/monthlyClose";
import { pendingQueues, type Queue, type QueueRow } from "../../lib/closeQueues";
import { expenseFolios } from "../../lib/expenseFilters";
import { buildCloseSnapshot, CloseSourcesConflict, closeStatus, collectionsSourcesFingerprint, nextCloseVersion, snapshotFingerprint, type ExistingClose } from "../../lib/closeAuthorization";
import { Dialog } from "../../design-system/Dialog";
import { useStore } from "../../app/StoreProvider";
import { formatMoneyExact, moneyToCents } from "../../lib/money";
import { setReturnOrigin } from "../../lib/returnOrigin";
import { signedAmountCents } from "../orders/payments";
import { SalesBreakdown, groupSales, saleDetail } from "./SalesBreakdown";
// #864: the ONE drilldown pattern for every figure of the close.
import { BreakdownList, BreakdownSheet, type BreakdownRow } from "./BreakdownSheet";
// #869: the compact waterfall of the SAME formula figures.

import { orderFolioLabel, orderItems } from "../../lib/orders";
// #987: the cost breakdown by product, order or channel — same canonical rows.
import { CostBreakdownSheet } from "./CostBreakdownSheet";
import { consumeNavigatingFromPanel, markNavigatingFromPanel, peekCostPanelOpen, peekNavigatingFromPanel, saveCostPanelState } from "./costBreakdownRestore";
import type { CostOrderMeta } from "../../lib/costBreakdown";

const hasSubCentFraction = (text: string): boolean => {
  const amount = parseAmount(text);
  return amount != null && Math.abs(amount - Math.round(amount * 100) / 100) > 1e-9;
};

// #129 (etapa de solo lectura) · #455 — composición contractual del dashboard
// de cierre: una columna narrativa con protagonista de resultado, fórmula de
// 5 filas, cobros como flujo DISTINTO y pendientes agrupados por causa (nunca
// un feed de identificadores). No cierra periodos, no autoriza repartos, no
// mueve dinero; los desconocido jamás se pinta como $0.

/** The CURRENT CDMX calendar month (the device's timezone is irrelevant). */
function cdmxCurrentMonth(): CloseMonth {
  const [year, month] = cdmxMonthKey(new Date().toISOString()).split("-").map(Number);
  return { year, month };
}

function shiftMonth(base: CloseMonth, offset: number): CloseMonth {
  const zeroBased = base.year * 12 + (base.month - 1) + offset;
  return { year: Math.floor(zeroBased / 12), month: (zeroBased % 12) + 1 };
}

function monthOffsetForKey(key: string): number | null {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match) return null;
  const current = cdmxCurrentMonth();
  return (Number(match[1]) - current.year) * 12 + Number(match[2]) - current.month;
}

function monthLabelForKey(key: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match) return "periodo sin determinar";
  return `${MONTH_NAMES[Number(match[2]) - 1]} ${match[1]}`;
}

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function hasCompleteSealedTotals(close: ExistingClose | null | undefined): boolean {
  const totals = close?.totals;
  if (!close || !totals || close.coverageComplete !== true) return false;
  const { salesCents, costCents, expensesCents, operatingResultCents, collectionsCents } = totals;
  const values = [salesCents, costCents, expensesCents, operatingResultCents, collectionsCents];
  return values.every((value) => typeof value === "number" && Number.isSafeInteger(value))
    && operatingResultCents === salesCents! - costCents! - expensesCents!;
}

/** Signed, 2-decimal, es-MX — the formula's costs and expenses carry a minus. */
function signedMoney(cents: number): string {
  const plain = formatMoneyExact(Math.abs(cents) / 100);
  return cents < 0 ? `−${plain}` : plain;
}

/** One aligned formula row: label left, tabular amount right. `cents`
 * null = still loading — a dash placeholder, never a $0 (stable skeleton). */
function FormulaRow({
  label, cents, strong = false, signed = false, onOpen, openLabel,
}: {
  label: string;
  cents: number | null;
  strong?: boolean;
  signed?: boolean;
  /** #456: rows open their traceable detail — “¿De dónde salen estos $X?”. */
  onOpen?: () => void;
  openLabel?: string;
}) {
  const text = cents === null ? "Pendiente" : signed ? signedMoney(cents) : formatMoneyExact(cents / 100);
  const body = (
    <>
      <span className={strong ? "text-ink" : "text-on-surface-soft"}>{label}</span>
      <span className={`tnum whitespace-nowrap ${strong ? "text-ink" : "text-on-surface"}`}>{text}</span>
    </>
  );
  if (!onOpen) {
    return <div className={`flex items-baseline justify-between gap-3 py-1 ${strong ? "font-semibold border-t border-rule" : ""}`}>{body}</div>;
  }
  return (
    <Button
      variant="ghost"
      onClick={onOpen}
      aria-label={openLabel ?? `${label} · ${text}`}
      className={`px-1! py-1! min-h-10 w-full flex justify-between! gap-3 rounded! text-left tracking-normal! ${strong ? "font-semibold! border-t! border-rule!" : "font-normal!"}`}
    >
      {body}
    </Button>
  );
}

/** #457: the filtered review QUEUE for one pending cause — same task, no
 * hash feeds. Search + state/affectation filters + progressive load; the
 * counts never claim a false zero («desconocido» ≠ «no afecta»). */
function QueueSheet({
  open, onClose, title, queue, periodKey, evidenceHint, confirmablePaymentIds, onConfirmPaymentDate,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  queue: Queue;
  /** #629 r2: filters survive closing/reopening the SAME period's queue —
   * the operator returns from an origin and finds her place, not row 1. */
  periodKey: string;
  /** #629 r2: the evidence-backed path this queue's rows resolve through. */
  evidenceHint?: string;
  confirmablePaymentIds?: ReadonlySet<string>;
  onConfirmPaymentDate?: (row: QueueRow) => void;
}) {
  const [query, setQuery] = useState("");
  const [affectation, setAffectation] = useState<"todas" | "desconocido">("todas");
  const [visible, setVisible] = useState(20);
  useEffect(() => { setQuery(""); setAffectation("todas"); setVisible(20); }, [periodKey]);
  const filtered = queue.rows.filter((row) => {
    if (affectation !== "todas" && row.affectsMonth !== affectation) return false;
    if (!query.trim()) return true;
    const needle = query.trim().toLowerCase();
    return `${row.reference} ${row.customerName} ${row.productName ?? ""}`.toLowerCase().includes(needle);
  });
  return (
    <Sheet open={open} onClose={onClose} title={title} className={queue.total <= 1 ? "md:max-w-lg!" : ""}>
      <p className="text-xs text-on-surface-soft">
        {queue.total} por revisar
        {queue.mesDesconocido > 0 && <> · {queue.mesDesconocido} con periodo por determinar (desconocido, no «fuera del mes»)</>}
      </p>
      {(queue.total > 1 || (queue.mesDesconocido > 0 && queue.mesDesconocido < queue.total)) && (
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
          {queue.total > 1 && <TextField label="Buscar por folio, clienta o producto" value={query} onChange={(event) => setQuery(event.target.value)} />}
          {queue.mesDesconocido > 0 && queue.mesDesconocido < queue.total && (
            <div className="flex items-end">
              <Button size="sm" variant={affectation === "desconocido" ? "secondary" : "ghost"} onClick={() => setAffectation((v) => (v === "desconocido" ? "todas" : "desconocido"))}>
                Solo por determinar
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="mt-3 space-y-2 max-h-[50vh] overflow-y-auto">
        {filtered.slice(0, visible).map((row, index) => (
          <div key={`${row.orderId}-${row.paymentId ?? row.reference}-${index}`} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule/60 pb-2">
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="text-sm text-ink">
                {row.reference} · {row.customerName}
              </p>
              <p className="text-xs text-on-surface-soft">
                {row.concept}
                {row.productName ? ` · ${row.productName}${row.quantity ? ` ×${row.quantity}` : ""}` : ""}
                {typeof row.amountCents === "number" ? ` · ${formatMoneyExact(row.amountCents / 100)}` : ""}
              </p>
            </div>
            {/* #880: an exception without a known origin carries NO linkPath —
                offer no button instead of a broken `/pedidos//ver`. */}
            {row.linkPath && (
            <Button size="sm" variant="secondary" onClick={() => {
              if (row.orderId && row.linkPath.startsWith("/pedidos/")) setReturnOrigin(row.orderId, "/productos/cierre");
              // A corte opened from the close arrives with fromPointList so the
              // ficha's «Volver» (history.back) lands back on the close.
              navigate(row.linkPath, {
                closeLineId: row.lineId,
                settlementPending: row.settlementPending,
                ...(row.linkPath.startsWith("/ventas/puntos") ? { fromPointList: true } : {}),
              });
            }}>
              {row.linkPath.startsWith("/ventas/puntos") ? "Ver corte" : row.linkPath.startsWith("/pedidos/") ? "Ver este pedido" : "Ver pedido"}
            </Button>
            )}
            {row.paymentId && confirmablePaymentIds?.has(`${row.orderId}__${row.paymentId}`) && onConfirmPaymentDate && (
              <Button size="sm" onClick={() => onConfirmPaymentDate(row)}>Confirmar fecha con evidencia</Button>
            )}
          </div>
        ))}
        {filtered.length > visible && (
          <Button size="sm" variant="ghost" className="w-full" onClick={() => setVisible((v) => v + 40)}>
            Cargar más ({filtered.length - visible} restantes)
          </Button>
        )}
        {filtered.length === 0 && <p className="text-sm text-on-surface-soft">Sin registros con esos criterios.</p>}
      </div>
      {evidenceHint && <p className="mt-3 text-xs text-ink-soft">{evidenceHint}</p>}
      {queue.total > 1 && <p className="mt-1 text-xs text-ink-soft">
        Las correcciones se registran en la entidad de origen con evidencia; nada se inventa para «poner en verde».
      </p>}
    </Sheet>
  );
}


// #629: the reviewed month survives the round trip to an origin and back —
// session-scoped (a fresh session starts at the current month), never a
// future month even if stale storage says so.
const MONTH_OFFSET_KEY = "store-os.close.monthOffset";
function restoredMonthOffset(): number {
  try {
    const raw = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(MONTH_OFFSET_KEY);
    const value = Number(raw);
    return Number.isSafeInteger(value) && value <= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** #631: one personal card charge — date, amount, motive; stamped on add. */
function PersonalChargeForm({ onAdd }: { onAdd: (charge: PersonalCardCharge) => void }) {
  const [date, setDate] = useState(todayIso());
  const [amountText, setAmountText] = useState("");
  const [motive, setMotive] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[9rem_8rem_1fr_auto] sm:items-end">
      <TextField label="Fecha" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      <TextField label="Importe" inputMode="decimal" placeholder="0.00" value={amountText} onChange={(event) => setAmountText(event.target.value)} />
      <TextField label="Motivo" placeholder="p. ej. compra personal" value={motive} onChange={(event) => setMotive(event.target.value)} />
      <Button
        variant="ghost"
        onClick={() => {
          const amount = parseAmount(amountText);
          if (hasSubCentFraction(amountText)) {
            setError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
            return;
          }
          if (!date || amount == null || amount <= 0 || !motive.trim()) {
            setError("Completa fecha, importe y motivo.");
            return;
          }
          setError(null);
          onAdd({
            id: `pc_${uid()}`,
            date,
            amountCents: moneyToCents(amount),
            motive: motive.trim(),
            confirmedBy: "owner",
            confirmedAt: new Date().toISOString(),
          });
          setAmountText("");
          setMotive("");
        }}
      >
        Agregar
      </Button>
      {error && <p role="alert" className="text-xs text-danger sm:col-span-4">{error}</p>}
    </div>
  );
}

/** #631: one transfer that pays a PRIOR profit distribution. */
function PriorTransferForm({ onAdd }: { onAdd: (transfer: PriorDistributionTransfer) => void }) {
  const [date, setDate] = useState(todayIso());
  const [amountText, setAmountText] = useState("");
  const [distributionId, setDistributionId] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[9rem_8rem_1fr_auto] sm:items-end">
      <TextField label="Fecha" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      <TextField label="Importe" inputMode="decimal" placeholder="0.00" value={amountText} onChange={(event) => setAmountText(event.target.value)} />
      <TextField label="Reparto enlazado (opcional)" placeholder="id del reparto" value={distributionId} onChange={(event) => setDistributionId(event.target.value)} />
      <Button
        variant="ghost"
        onClick={() => {
          const amount = parseAmount(amountText);
          if (hasSubCentFraction(amountText)) {
            setError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
            return;
          }
          if (!date || amount == null || amount <= 0) {
            setError("Completa fecha e importe.");
            return;
          }
          setError(null);
          onAdd({
            id: `tr_${uid()}`,
            date,
            amountCents: moneyToCents(amount),
            medium: "transfer",
            ...(distributionId.trim() ? { distributionId: distributionId.trim() } : {}),
            confirmedBy: "owner",
            confirmedAt: new Date().toISOString(),
          });
          setAmountText("");
          setDistributionId("");
        }}
      >
        Agregar
      </Button>
      {error && <p role="alert" className="text-xs text-danger sm:col-span-4">{error}</p>}
    </div>
  );

}

async function loadCloseSources(storeId: string, period: string) {
  const core = loadCloseCore(storeId);
  const receipts = core.then(async ({ orders }) => {
    const payments = await loadOrderPaymentsDocs(orders.map((order) => order.id), true);
    for (const order of orders) {
      const rows = payments[order.id];
      if (!Array.isArray(rows) || rows.some((row) => row.orderId !== order.id || row.storeId !== storeId
        || !Number.isFinite(row.amount) || !["payment", "adjustment"].includes(row.kind)
        || (!!row.date && !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(row.date)))) {
        throw new CloseSourcesConflict();
      }
      if (typeof order.paymentsReceivedCents === "number"
        && rows.reduce((sum, row) => sum + signedAmountCents(row.amount), 0) !== order.paymentsReceivedCents) {
        throw new CloseSourcesConflict();
      }
    }
    return payments;
  });
  const [financial, payments, bases, existing, reconciliation, adjustments, settlement, closeAdjustments, paymentDateConfirmations] = await Promise.allSettled([
    core, receipts, loadAdoptedCostBases(storeId, true), loadLatestClose(storeId, period, true),
    loadCloseReconciliation(storeId, period, true), loadHistoricalFinancialAdjustments(storeId, period), loadSettlementCloseEvidence(storeId),
    loadCloseAdjustmentsForStore(storeId), loadUndatedPaymentDateConfirmations(storeId),
  ]);
  return { financial, payments, bases, existing, reconciliation, adjustments, settlement, closeAdjustments, paymentDateConfirmations };
}

type CloseSourceReads = Awaited<ReturnType<typeof loadCloseSources>>;
const resultOf = <T,>(result?: PromiseSettledResult<T>) => result?.status === "fulfilled" ? result.value : undefined;

type CutReference = { pointId: string; corteId: string; date: string; label: string };
type TraceRow = BreakdownRow & { cut?: CutReference };

// PointsOfSaleScreen numbers equal confirmation times per point before filtering archived cuts or months.
function pointCutReferences(operations: PointOperation[], storeId: string) {
  const cuts = operations.filter(op => op.storeId === storeId && op.kind === "corte").sort((a, b) =>
    (b.effectiveDate ?? b.confirmedAt ?? "").localeCompare(a.effectiveDate ?? a.confirmedAt ?? "")
    || (b.confirmedAt ?? "").localeCompare(a.confirmedAt ?? "") || b.id.localeCompare(a.id));
  const clock = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const counts = new Map<string, number>();
  const references = new Map<string, CutReference>();
  for (const cut of cuts) {
    const timestamp = Date.parse(cut.confirmedAt);
    const time = Number.isFinite(timestamp) ? clock.format(timestamp) : "hora no disponible";
    const key = JSON.stringify([cut.pointId, time]);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    if (cut.status !== "anulado" && cut.effectiveDate && cut.pointId && cut.id) {
      references.set(cut.id, { pointId: cut.pointId, corteId: cut.id, date: cut.effectiveDate,
        label: `Corte · ${time}${index === 1 ? "" : ` · ${index}`}` });
    }
  }
  return references;
}

export function MonthlyCloseScreen({ suspended = false }: { suspended?: boolean } = {}) {

function adoptedCostBaseDocIdOf(storeId: string, productId: string, variantId?: string): string {
  return `${storeId}__${productId}__${variantId ?? "-"}`;
}
  const { state, activeStore, stateStatus, draftOwnerId } = useStore();
  const [offset, setOffset] = useState(restoredMonthOffset);
  // #456: which figure's drilldown sheet is open (null = none).
  const [detail, setDetail] = useState<null | "sales" | "costs" | "expenses" | "margin" | "result" | "collections" | "checks">(null);
  // #457: which review QUEUE is open (null = none).
  const [reviewing, setReviewing] = useState(false);
  const [queue, setQueue] = useState<null | "pedidos" | "cobros" | "costo" | "evidencia" | "cortes">(null);
  // #458: the period's AUTHORIZED snapshot (null = not closed) + confirm dialog.
  const [reviewed, setReviewed] = useState<string | null>(null);
  const latestReview = useRef<string | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const month = useMemo(() => shiftMonth(cdmxCurrentMonth(), offset), [offset]);
  useEffect(() => {
    try {
      sessionStorage.setItem(MONTH_OFFSET_KEY, String(offset));
    } catch {
      // Private-mode storage may be unavailable; month navigation still works.
    }
  }, [offset]);
  const periodKey = `${month.year}-${String(month.month).padStart(2, "0")}`;
  const activeStoreId = activeStore?.id ?? "";
  const costPanelKey = `${activeStoreId}:${periodKey}`;
  // #987: the cost breakdown panel keeps its session state per store+period —
  // returning from «Ver detalle» reopens it with the same grouping, search,
  // filters, order and scroll position. Only a REAL return (the visited
  // pedido/corte's «Volver») resurrects it, never an ordinary remount.
  const [costDetailOpen, setCostDetailOpen] = useState(() => peekNavigatingFromPanel() && peekCostPanelOpen(costPanelKey));
  // StrictMode runs this mount twice: consume the one-shot flag only after
  // the committed pass, never inside the double-invoked initializer.
  useEffect(() => { consumeNavigatingFromPanel(); }, []);
  const openCostDetail = () => { saveCostPanelState(costPanelKey, { open: true }); setCostDetailOpen(true); };
  const closeCostDetail = () => { saveCostPanelState(costPanelKey, { open: false }); setCostDetailOpen(false); };
  const onFlowOpen = (key: "sales" | "costs" | "margin" | "expenses" | "result") => {
    if (key === "costs") openCostDetail(); else setDetail(key);
  };
  // The shared provider may replace its arrays after unrelated writes. Only
  // changed records for this store invalidate this review's financial reads.
  const liveSources = useMemo(() => JSON.stringify([
    state.orders, state.expenses, state.products, state.points, state.pointOperations, state.purchases,
  ].map((records) => (records ?? []).filter((row) => row.storeId === activeStoreId))), [
    activeStoreId, state.orders, state.expenses, state.products, state.points, state.pointOperations, state.purchases,
  ]);
  // A key change means a DIFFERENT period/store: fresh view, never the
  // previous period's panels. The first run (same mount) does NOT touch
  // costDetailOpen — a return from «Ver detalle» restored it in useState.
  const prevCostPanelKeyRef = useRef(costPanelKey);
  useEffect(() => {
    const keyChanged = prevCostPanelKeyRef.current !== costPanelKey;
    prevCostPanelKeyRef.current = costPanelKey;
    setReviewing(false); setDetail(null); setQueue(null);
    if (keyChanged) setCostDetailOpen(false);
  }, [activeStoreId, periodKey, costPanelKey]);
  const request = useMemo(() => ({ activeStoreId, periodKey, stateStatus, retry, liveSources }), [
    activeStoreId, periodKey, stateStatus, retry, liveSources,
  ]);
  const [loaded, setLoaded] = useState<{ request: typeof request; sources: CloseSourceReads }>();
  // #866: revisit an already-loaded, still-valid period without a redundant
  // second query round. Session-scoped, in-component cache (nothing persists,
  // nothing crosses stores) keyed by the SAME request identity that already
  // invalidates on any source change (storeId · period · live sources · retry).
  // In-flight promises are deduplicated, so A→B→A races resolve per key.
  const closeCache = useRef(new Map<string, { reads?: CloseSourceReads; promise?: Promise<CloseSourceReads> }>());
  const requestKey = JSON.stringify(request);
  const sources = loaded?.request === request
    ? loaded.sources
    : closeCache.current.get(requestKey)?.reads;
  useEffect(() => {
    if (!request.activeStoreId || request.stateStatus !== "ready") return;
    let alive = true;
    let entry = closeCache.current.get(requestKey);
    if (!entry) {
      entry = {};
      // loadCloseSources settles (allSettled) — failures stay per-key states.
      const pending = entry;
      pending.promise = loadCloseSources(request.activeStoreId, request.periodKey).then((reads) => {
        pending.reads = reads;
        return reads;
      });
      closeCache.current.set(requestKey, pending);
      // Bound the cache to the most recent periods; insertion order evicts.
      while (closeCache.current.size > 6) closeCache.current.delete(closeCache.current.keys().next().value as string);
    }
    if (entry.reads) {
      setLoaded({ request, sources: entry.reads });
      return () => { alive = false; };
    }
    void entry.promise!.then((reads) => {
      if (alive) setLoaded({ request, sources: reads });
    });
    return () => { alive = false; };
  }, [request, requestKey]);
  // #866 QA: a saved reconciliation must travel INTO the cache entry and the
  // loaded sources — otherwise revisiting the period (A→B→A) serves the
  // pre-save read and the just-saved cotejo renders empty / «Cotejo
  // pendiente» again.
  const recordSavedReconciliation = (saved: CloseReconciliationDoc) => {
    const showingThisPeriod = loaded?.request === request;
    const reads = showingThisPeriod ? loaded.sources : closeCache.current.get(requestKey)?.reads;
    if (!reads) return;
    const next: CloseSourceReads = { ...reads, reconciliation: { status: "fulfilled", value: saved } };
    const entry = closeCache.current.get(requestKey);
    if (entry) entry.reads = next;
    if (showingThisPeriod) setLoaded({ request, sources: next });
  };
  // #866 QA: EXTERNAL writes (another session sealing this period or saving
  // its reconciliation) invalidate the session cache while the screen stays
  // mounted — a sealed period must stop rendering as a preliminary estimate.
  // Bounded listeners (one doc + one per-period query), unsubscribed on
  // store/period change or unmount; our own acknowledged saves may cost one
  // redundant server-directed reload, never a stale figure.
  useEffect(() => {
    if (!request.activeStoreId || request.stateStatus !== "ready") return;
    return watchCloseEvidence(request.activeStoreId, request.periodKey, () =>
      setRetry((attempt) => attempt + 1));
  }, [request.activeStoreId, request.stateStatus, request.periodKey]);
  const financial = resultOf(sources?.financial);
  const storeOrders = financial?.orders ?? [];
  const existingClose = resultOf(sources?.existing);
  const adoptedBases = resultOf(sources?.bases) ?? [];
  const adjustmentsFailed = sources?.closeAdjustments.status === "rejected";
  const pendingAdjustments = (resultOf(sources?.closeAdjustments) ?? []).filter((entry) =>
    entry.kind === "pending" && (!entry.appliesTo || entry.appliesTo === periodKey)
  );
  const pendingOriginAdjustments = (resultOf(sources?.closeAdjustments) ?? []).filter((entry) =>
    entry.kind === "pending" && existingClose?.id === entry.originCloseId
  );
  const paymentsFailed = sources?.financial.status === "fulfilled" && sources.payments.status === "rejected";
  const sourcesIssue = paymentsFailed ? "No se pudieron verificar todos los cobros del periodo."
    : stateStatus === "error" || (sources && Object.values(sources).some((source) => source.status === "rejected"))
    ? "No se pudieron verificar todas las fuentes financieras del periodo."
    : !sources ? "Las fuentes financieras del periodo todavía se están cargando." : undefined;
  // #968: a failed PAYMENTS read blocks the close (closeStatus) but never
  // hides the sales arithmetic — las ventas no dependen de los cobros.
  const figuresReady = !!sources && sources.financial.status === "fulfilled"
    && Object.entries(sources).every(([key, source]) => source.status !== "rejected" || key === "payments");

  // #631: the period's collections reconciliation — Fer's observed totals per
  // medium plus personal-card/prior-distribution annotations (owner writes).
  const [reconciliation, setReconciliation] = useState<CloseReconciliationDoc | null>(null);
  const [reconError, setReconError] = useState(false);
  const [observedCashText, setObservedCashText] = useState("");
  const [observedTransferText, setObservedTransferText] = useState("");
  const [personalCharges, setPersonalCharges] = useState<PersonalCardCharge[]>([]);
  const [priorTransfers, setPriorTransfers] = useState<PriorDistributionTransfer[]>([]);
  const [savingRecon, setSavingRecon] = useState(false);
  const [reconSaveError, setReconSaveError] = useState<string | null>(null);
  // #632: the BUSINESS total of the shared card statement Fer confirms.
  const [cardStatementText, setCardStatementText] = useState("");
  const [sharedCardStatementText, setSharedCardStatementText] = useState("");
  const [dueDateText, setDueDateText] = useState("");
  const [dueDateRemovalOpen, setDueDateRemovalOpen] = useState(false);
  const [dueDateRemovalReason, setDueDateRemovalReason] = useState("");
  const [dueDateChangeReason, setDueDateChangeReason] = useState("");
  const [statementRetirementOpen, setStatementRetirementOpen] = useState(false);
  const [statementRetirementReason, setStatementRetirementReason] = useState("");
  // #654: optional statement import (private temporary area per store).
  const [statementImportOpen, setStatementImportOpen] = useState(false);
  // Track the request object whose source read completed; this prevents stale
  // reconciliation drafts from crossing store or period changes.
  const [reconLoadedId, setReconLoadedId] = useState<typeof request | null>(null);
  const [distributions, setDistributions] = useState<ProfitDistributionDoc[]>([]);
  const [distributionsLoaded, setDistributionsLoaded] = useState(false);
  const [distributionsFailed, setDistributionsFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!activeStoreId) return;
    setDistributions([]);
    setDistributionsLoaded(false);
    setDistributionsFailed(false);
    loadStoreProfitDistributions(activeStoreId)
      .then((docs) => {
        if (!alive) return;
        setDistributions(docs);
        setDistributionsLoaded(true);
        setDistributionsFailed(false);
      })
      .catch(() => {
        if (!alive) return;
        setDistributionsLoaded(false);
        setDistributionsFailed(true);
      });
    return () => { alive = false; };
  }, [activeStoreId]);
  useEffect(() => {
    const reconciliationRead = sources?.reconciliation;
    const doc_ = resultOf(reconciliationRead);
    setReconError(reconciliationRead?.status === "rejected");
    setReconciliation(doc_ ?? null);
    setObservedCashText(typeof doc_?.observed?.cashCents === "number" ? String(doc_.observed.cashCents / 100) : "");
    setObservedTransferText(typeof doc_?.observed?.transferCents === "number" ? String(doc_.observed.transferCents / 100) : "");
    setPersonalCharges(doc_?.personalCardCharges ?? []);
    setPriorTransfers(doc_?.priorDistributionTransfers ?? []);
    setCardStatementText(typeof doc_?.cardStatement?.businessCents === "number" ? String(doc_.cardStatement.businessCents / 100) : "");
    setSharedCardStatementText(typeof doc_?.cardStatement?.sharedCents === "number" ? String(doc_.cardStatement.sharedCents / 100) : "");
    setDueDateText(doc_?.cardStatement?.dueDate ?? "");
    setDueDateChangeReason("");
    setReconLoadedId(reconciliationRead?.status === "fulfilled" ? request : null);
  }, [sources?.reconciliation, request]);

  const computeClose = (reads: CloseSourceReads | undefined) => {
    const core = resultOf(reads?.financial);
    return monthlyClose({
      storeId: activeStoreId, month,
      orders: core?.orders ?? [],
      historicalAdjustments: resultOf(reads?.adjustments),
      paymentDateConfirmations: resultOf(reads?.paymentDateConfirmations),
      settlementEvidence: resultOf(reads?.settlement),
      paymentsByOrder: resultOf(reads?.payments) ?? {},
      expenses: core?.expenses ?? [], customers: state.customers ?? [],
      purchases: core?.purchases,
      pointOperations: core?.pointOperations, points: core?.points, products: core?.products,
      adoptedCostBases: (resultOf(reads?.bases) ?? []).map((base) => ({ ...base, variantId: base.variantId ?? undefined })),
    });
  };
  const close = computeClose(sources);
  // #654: existing period records the match engine may propose against —
  // review-only; the proposal view never applies or classifies anything.
  const matchCandidates = useMemo(() => close.details.collections
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date))
    .map((row) => ({
      id: row.sourceId ?? row.reference,
      kind: "cobro" as const,
      date: row.date,
      amountCents: Math.abs(row.amountCents),
    })), [close]);
  const paymentDateConfirmations = resultOf(sources?.paymentDateConfirmations) ?? [];
  const loading = !sources || !financial || sources.bases.status === "rejected" || sources.settlement.status === "rejected"
    || sources.paymentDateConfirmations.status === "rejected";
  const monthName = `${MONTH_NAMES[month.month - 1]} ${month.year}`;
  const isCurrentMonth = offset === 0;

  const c = close.coverage;
  const queues = pendingQueues({
    storeId: activeStoreId,
    month,
    coverage: c,
    orders: storeOrders,
    customers: state.customers ?? [],
  });
  const paymentRecords = resultOf(sources?.payments) ?? {};
  const confirmablePaymentIds = !loading && !paymentsFailed ? new Set(c.unconfirmedCollections.flatMap((entry) => {
    if (entry.convertedOrder || entry.paymentId === "anticipo_sin_recibo") return [];
    const source = paymentRecords[entry.orderId]?.find((payment) => payment.id === entry.paymentId);
    return source?.kind === "payment" && !source.date ? [`${entry.orderId}__${entry.paymentId}`] : [];
  })) : new Set<string>();
  const openDateConfirmation = (row: QueueRow) => {
    setDateConfirmationRow(row);
    const previous = paymentDateConfirmations.find((entry) =>
      entry.orderId === row.orderId && entry.paymentId === row.paymentId
    );
    setDateConfirmation(previous?.date ?? "");
    setDateEvidenceRef(previous?.evidenceRef ?? "");
    setDateConfirmationError(null);
  };
  const saveDateConfirmation = async () => {
    if (!dateConfirmationRow?.paymentId || !activeStoreId || !isOwner) return;
    const payment = paymentRecords[dateConfirmationRow.orderId]?.find((entry) => entry.id === dateConfirmationRow.paymentId);
    if (!payment || payment.kind !== "payment" || payment.date) {
      setDateConfirmationError("El recibo cambió o ya tiene fecha. Actualiza la preparación y vuelve a revisar.");
      return;
    }
    if (!dateConfirmation || !dateEvidenceRef.trim()) {
      setDateConfirmationError("Registra la fecha respaldada y una referencia de evidencia.");
      return;
    }
    if (dateConfirmation > cdmxToday()) {
      setDateConfirmationError("La fecha del cobro no puede ser posterior a hoy en CDMX.");
      return;
    }
    setDateConfirmationSaving(true);
    setDateConfirmationError(null);
    try {
      const previous = paymentDateConfirmations.find((entry) =>
        entry.orderId === dateConfirmationRow.orderId && entry.paymentId === dateConfirmationRow.paymentId
      );
      await confirmUndatedPaymentDate({
        storeId: activeStoreId,
        orderId: dateConfirmationRow.orderId,
        paymentId: dateConfirmationRow.paymentId,
        date: dateConfirmation,
        evidenceRef: dateEvidenceRef.trim(),
        expectedRevision: previous?.revision ?? 0,
      });
      setDateConfirmationRow(null);
      setRetry((attempt) => attempt + 1);
    } catch (error) {
      setDateConfirmationError(error instanceof Error ? error.message : "No se pudo confirmar la fecha del cobro.");
    } finally {
      setDateConfirmationSaving(false);
    }
  };
  // Grouped pendings: one row per CAUSE with a count and a human explanation —
  // never a feed of individual hashes.
  const pendings: Array<{ count: number; label: string; actionLabel?: string; onOpen?: () => void }> = [];
  if (c.deliveredWithoutDate.length > 0) {
    pendings.push({
      count: c.deliveredWithoutDate.length,
      label: c.deliveredWithoutDate.length === 1 ? "pedido entregado sin fecha verificable" : "pedidos entregados sin fecha verificable",
      actionLabel: "Revisar pedidos",
      onOpen: () => setQueue("pedidos"),
    });
  }
  if (c.linesWithoutCost.length > 0) {
    const pieces = c.linesWithoutCost.reduce((sum, entry) => sum + entry.quantity, 0);
    pendings.push({
      count: pieces,
      label: c.linesWithoutCost.some(item => item.unclassified)
        ? pieces === 1 ? "renglón por identificar" : "piezas por verificar"
        : pieces === 1 ? "producto vendido sin costo conocido" : "productos vendidos sin costo conocido",
      actionLabel: c.linesWithoutCost.some(item => item.unclassified) ? "Ver renglón" : "Revisar costo",
      onOpen: () => setQueue("costo"),
    });
  }
  if (c.deliveredWithoutLine.length > 0) {
    const pieces = c.deliveredWithoutLine.reduce((sum, entry) => sum + entry.quantity, 0);
    pendings.push({
      count: pieces,
      label: pieces === 1 ? "pieza entregada que ya no está en el pedido" : "piezas entregadas que ya no están en el pedido",
      actionLabel: "Revisar evidencia",
      onOpen: () => setQueue("evidencia"),
    });
  }
  const evidenceCount = c.unreadableData.filter(item => queues.evidenciaPendiente.rows.some(row => row.orderId === item.orderId)).length;
  if (evidenceCount) {
    pendings.push({
      count: evidenceCount,
      label: c.unreadableData.every(item => item.shippingChargeCents) ? "envío pagado por clienta incluido en ventas"
        : c.unreadableData.every(item => item.unresolvedLegacyCents) ? "liquidación sin fecha comprobada" : close.settlement
        ? c.unreadableData.length === 1 ? "partida pendiente de verificar" : "partidas pendientes de verificar"
        : c.unreadableData.length === 1 ? "pedido con datos no interpretables" : "pedidos con datos no interpretables",
      actionLabel: "Revisar evidencia",
      onOpen: () => setQueue("evidencia"),
    });
  }
  // #630 r2: seal every UNSEEN adopted dimension the close just used —
  // idempotent (create-only doc id); a race with another session returns the
  // existing frozen base. Failure is non-fatal: the live base still computes.
  const inheritedSignature = close.coverage.linesWithInheritedCost
    .map((line) => `${line.productId ?? "?"}|${line.variantId ?? "-"}|${line.unitCost}`)
    .sort()
    .join(";");
  useEffect(() => {
    if (loading || sourcesIssue || !activeStoreId || !inheritedSignature) return;
    let alive = true;
    (async () => {
      for (const line of close.coverage.linesWithInheritedCost) {
        if (!line.productId) continue;
        const id = adoptedCostBaseDocIdOf(activeStoreId, line.productId, line.variantId);
        if (adoptedBases.some((base) => base.id === id)) continue;
        try {
          const sealed = await adoptCostBase({
            id,
            storeId: activeStoreId,
            productId: line.productId,
            variantId: line.variantId ?? null,
            unitCost: line.unitCost,
            provenance: "catalog_at_adoption",
            adoptedAt: new Date().toISOString(),
            adoptedBy: draftOwnerId ?? "",
          });
          if (alive) setLoaded((prev) => {
            if (!prev || prev.request !== request || prev.sources.bases.status !== "fulfilled") return prev;
            const value = prev.sources.bases.value;
            if (value.some((base) => base.id === sealed.id)) return prev;
            return { ...prev, sources: { ...prev.sources, bases: { status: "fulfilled", value: [...value, sealed] } } };
          });
        } catch {
          // Best-effort seal: retry on the next computation.
        }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, inheritedSignature, loading, sourcesIssue]);

  // #630: transition bases are INFORMATIONAL — the merchandise predates the
  // historical-cost policy, so no captured cost is ever coming. One note with
  // the count and the reason (NOT a pending: it never blocks the official
  // close nor lights the «En revisión» badge); the per-line cost detail
  // carries the adopted base.
  const inheritedPieces = c.linesWithInheritedCost.reduce((sum, entry) => sum + entry.quantity, 0);
  const [expenseEvidenceOpen, setExpenseEvidenceOpen] = useState(false);
  if (c.unreadableExpenses.length > 0) {
    pendings.push({
      count: c.unreadableExpenses.length,
      label: c.unreadableExpenses.length === 1 ? "gasto con fecha no interpretable" : "gastos con fecha no interpretable",
      actionLabel: "Ver gastos",
      onOpen: () => setExpenseEvidenceOpen(true),
    });
  }

  const cutFields = {
    soldCostCents: "Costo de venta", writeOffCostCents: "Baja de punto",
    grossSaleCents: "Venta de punto", commissionCents: "Comisión de punto",
  };
  const countPieces = c.pointCortesWithoutCost.every(gap => Number.isSafeInteger(gap.pendingUnits) && gap.pendingUnits > 0);
  const cutQueue = {
    ...queues.cortesSinCosto,
    total: countPieces ? queues.cortesSinCosto.total : c.pointCortesWithoutCost.length,
    rows: queues.cortesSinCosto.rows.map((row, index) => {
      const { field, pendingUnits, issue } = c.pointCortesWithoutCost[index];
      // Issue gaps (fecha/cantidad ilegible) already carry their exact cause
      // from the queue; restating them as a cost gap hides the real reason.
      if (issue) return row;
      const concept = field && field in cutFields ? cutFields[field as keyof typeof cutFields] : "Costo de corte";
      const reason = Number.isSafeInteger(pendingUnits) && pendingUnits > 0
        ? `${pendingUnits} ${pendingUnits === 1 ? "pieza" : "piezas"} sin costo conocido`
        : "importe no verificable";
      return { ...row, concept: `${concept} · ${reason}` };
    }),
  };
  if (cutQueue.total) pendings.push({
    count: cutQueue.total,
    label: countPieces
      ? cutQueue.total === 1 ? "pieza de corte sin costo" : "piezas de corte sin costo"
      : cutQueue.total === 1 ? "importe de corte por verificar" : "importes de cortes por verificar",
    actionLabel: "Ver cortes", onOpen: () => setQueue("cortes"),
  });
  const [ticketsOpen, setTicketsOpen] = useState(false);
  useEffect(() => { setTicketsOpen(false); setExpenseEvidenceOpen(false); }, [activeStoreId, periodKey]);
  // #631 r2: modifying an origin invalidates the affected verification — the
  // saved doc stores the fingerprint of the cobros it cotejó; a mismatch (or
  // a pre-fix doc without one) reads as INVALIDADA, never as «Guardada».
  const sourcesFingerprint = collectionsSourcesFingerprint(close);
  const verifiedReconciliation = reconLoadedId === request
    ? reconciliation : resultOf(sources?.reconciliation);
  const reconciliationStale = !!verifiedReconciliation && verifiedReconciliation.sourceFingerprint !== sourcesFingerprint;

  // #458 r2: CDMX date (never the UTC slice — the UTC day rolls 6h early)
  // and the store's activation date: a mid-month activation makes the period
  // PARTIAL — never declared «íntegro» without an explicit PO policy.
  const official = closeStatus({
    month,
    today: cdmxToday(),
    close,
    existing: existingClose ?? undefined,
    activationDate: activeStore?.createdAt?.slice(0, 10),
    paymentsFailed,
    adjustmentsFailed,
    // #631 r2: a saved reconciliation over OTHER sources is stale — the
    // period cannot be declared íntegro on top of a dead verification.
    reconciliationStale,
    sourcesIssue,
  });
  const isOwner = !!activeStore?.ownerUid && activeStore.ownerUid === draftOwnerId;
  const [dateConfirmationRow, setDateConfirmationRow] = useState<QueueRow | null>(null);
  const [dateConfirmation, setDateConfirmation] = useState("");
  const [dateEvidenceRef, setDateEvidenceRef] = useState("");
  const [dateConfirmationSaving, setDateConfirmationSaving] = useState(false);
  const [dateConfirmationError, setDateConfirmationError] = useState<string | null>(null);
  const correctablePaymentDates = !loading && !paymentsFailed && isOwner
    ? paymentDateConfirmations.flatMap((confirmation) => {
      if (confirmation.date.slice(0, 7) !== periodKey) return [];
      const order = storeOrders.find((candidate) => candidate.id === confirmation.orderId);
      const payment = paymentRecords[confirmation.orderId]?.find((candidate) => candidate.id === confirmation.paymentId);
      if (!order || !payment || payment.kind !== "payment" || payment.date
        || signedAmountCents(payment.amount) !== confirmation.amountCents || payment.method !== confirmation.method) return [];
      const row: QueueRow = {
        orderId: order.id, paymentId: payment.id, reference: orderFolioLabel(order),
        customerName: state.customers?.find((customer) => customer.id === order.customerId)?.name ?? "Sin clienta",
        concept: "Cobro con fecha confirmada", amountCents: confirmation.amountCents,
        status: "revisado", affectsMonth: "si", linkPath: "/productos/pedidos",
      };
      return [{ confirmation, row }];
    })
    : [];
  const canPrepareReconciliation = isOwner || (!!draftOwnerId && (activeStore?.memberUids ?? []).includes(draftOwnerId));
  const reviewFingerprint = (calculation: typeof close, verification: CloseReconciliationDoc | null | undefined) =>
    JSON.stringify([activeStoreId, periodKey, draftOwnerId, calculation, verification ?? null,
      distributionsLoaded, distributionsFailed, distributions]);
  const readyReview = official.canClose && isOwner ? reviewFingerprint(close, verifiedReconciliation) : null;
  const confirmClose = reviewed !== null && reviewed === readyReview;
  useLayoutEffect(() => {
    latestReview.current = confirmClose ? reviewed : null;
    return () => { latestReview.current = null; };
  }, [confirmClose, reviewed]);
  useEffect(() => {
    if (reviewed === null || reviewed === readyReview) return;
    setReviewed(null);
    setCloseError(new CloseSourcesConflict().message);
  }, [reviewed, readyReview]);

  async function confirmAuthorization() {
    if (!confirmClose || !reviewed || !draftOwnerId || authorizing) return;
    const isCurrent = () => latestReview.current === reviewed;
    setAuthorizing(true);
    setCloseError(null);
    try {
      const fresh = await loadCloseSources(activeStoreId, periodKey);
      if (Object.values(fresh).some((source) => source.status !== "fulfilled")) throw new CloseSourcesConflict();
      const core = resultOf(fresh.financial);
      if (!core) throw new CloseSourcesConflict();
      const recalculated = computeClose(fresh);
      const verification = resultOf(fresh.reconciliation);
      const eligible = closeStatus({
        month, today: cdmxToday(), close: recalculated,
        existing: resultOf(fresh.existing) ?? undefined,
        activationDate: activeStore?.createdAt?.slice(0, 10),
        paymentsFailed: fresh.payments.status === "rejected",
        adjustmentsFailed: fresh.closeAdjustments.status === "rejected",
        reconciliationStale: !!verification && verification.sourceFingerprint !== collectionsSourcesFingerprint(recalculated),
      });
      if (!isCurrent() || !eligible.canClose || reviewFingerprint(recalculated, verification) !== reviewed) {
        throw new CloseSourcesConflict();
      }
      const snapshot = buildCloseSnapshot({
        storeId: activeStoreId, close: recalculated, uid: draftOwnerId,
        now: new Date().toISOString(), version: nextCloseVersion(resultOf(fresh.existing)?.version),
        // #968: closing the in-progress month is an early cut — persist the
        // real cut date/time so rules allow it and the version is traceable.
        cutScope: isCurrentMonth ? { cutAt: new Date().toISOString(), throughDate: cdmxToday() } : undefined,
        // The exact reviewed calculation, saved observations and distribution
        // links are checked above. Never seal unsaved input values.
        reconciliation: { current: reviewCurrent, media: savedView.media },
      });
      await authorizeMonthlyClose(snapshot, core.pointOperations, isCurrent);
      setReviewed(null);
      setRetry((attempt) => attempt + 1);
    } catch (error: unknown) {
      if (error instanceof Error && (error.name === "PointCloseConflict" || error.name === "CloseSourcesConflict" || error.name === "ReconciliationInvariantError")) {
        setReviewed(null);
        setCloseError(error.message);
        setRetry((attempt) => attempt + 1);
      } else {
        setCloseError("No se pudo autorizar el cierre. Revisa tu conexión; si persiste, verifica que eres la dueña de la tienda.");
      }
    } finally {
      setAuthorizing(false);
    }
  }

  if (!activeStore) return null;
  // Actor display: the owner reads as «la dueña» (platform users are not in
  // the store's state); any other actor keeps its UID (auditable).
  const ownerName = existingClose?.authorizedByUid === activeStore.ownerUid ? "la dueña" : existingClose?.authorizedByUid ?? "";

  // #631: pure derivation over the loaded doc + the drafts in the inputs.
  const observedCash = parseAmount(observedCashText);
  const observedTransfer = parseAmount(observedTransferText);
  const reconciliationView = reconcileCollections({
    registered: close.collectionsByMedium,
    observed: {
      ...(observedCash != null ? { cashCents: moneyToCents(observedCash) } : {}),
      ...(observedTransfer != null ? { transferCents: moneyToCents(observedTransfer) } : {}),
    },
    personalCardCharges: personalCharges,
    priorDistributionTransfers: priorTransfers,
    distributions: distributions.filter((doc_) => doc_.storeId === activeStoreId),
  });
  const sealedPeriodDistributions = existingClose
    ? distributions.filter((doc_) => doc_.storeId === activeStoreId && doc_.period === periodKey && doc_.closeId === existingClose.id)
    : [];
  const sealedPeriodDistributedCents = sealedPeriodDistributions.reduce((sum, distribution) => sum + distribution.authorizedAmountCents, 0);

  async function saveReconciliation() {
    // Devolución Testing 12-dic (Mayor, F3): the save guard follows the same
    // permission the rules and the capture UI grant (owner OR member) — a
    // member's reconciliation must persist, never return silently as if saved.
    if (!activeStore || !canPrepareReconciliation || sourcesIssue || !distributionsLoaded || distributionsFailed || reconLoadedId !== request) return;
    setReconSaveError(null);
    const cash = parseAmount(observedCashText) ?? null;
    const transfer = parseAmount(observedTransferText) ?? null;
    const businessStatement = parseAmount(cardStatementText);
    const sharedStatement = parseAmount(sharedCardStatementText);
    if ([observedCashText, observedTransferText, cardStatementText, sharedCardStatementText].some(hasSubCentFraction)) {
      setReconSaveError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
      return;
    }
    if ((businessStatement != null && businessStatement < 0) || (sharedStatement != null && sharedStatement < 0)) {
      setReconSaveError("Los importes del estado de la tarjeta no pueden ser negativos.");
      return;
    }
    const previousDueDate = reconciliation?.cardStatement?.dueDate ?? null;
    const nextDueDate = dueDateText || null;
    const nextBusinessCents = businessStatement == null ? null : Math.round(businessStatement * 100);
    const nextSharedCents = sharedStatement == null ? null : Math.round(sharedStatement * 100);
    const statementAmountsChanged = nextBusinessCents !== (reconciliation?.cardStatement?.businessCents ?? null) ||
      nextSharedCents !== (reconciliation?.cardStatement?.sharedCents ?? null);
    if ((typeof reconciliation?.cardStatement?.businessCents === "number" && businessStatement == null) ||
      (typeof reconciliation?.cardStatement?.sharedCents === "number" && sharedStatement == null)) {
      setReconSaveError("Los importes confirmados siguen vigentes. Usa la acción explícita de retiro si deben quitarse.");
      return;
    }
    if (previousDueDate && !nextDueDate && !dueDateChangeReason) {
      setReconSaveError("Para quitar la fecha límite confirmada, usa la acción explícita de retiro.");
      return;
    }
    setSavingRecon(true);
    try {
      const savedAt = new Date().toISOString();
      const saved = await saveCloseReconciliation({
        id: closeReconciliationDocId(activeStore.id, periodKey),
        storeId: activeStore.id,
        period: periodKey,
        ...(cash !== null || transfer !== null
          ? { observed: { ...(cash !== null ? { cashCents: moneyToCents(cash) } : {}), ...(transfer !== null ? { transferCents: moneyToCents(transfer) } : {}) } }
          : {}),
        ...(personalCharges.length > 0 ? { personalCardCharges: personalCharges } : {}),
        ...(priorTransfers.length > 0 ? { priorDistributionTransfers: priorTransfers } : {}),
        ...((cash === null && transfer === null && reconciliation?.observed)
          || (personalCharges.length === 0 && reconciliation?.personalCardCharges?.length)
          || (priorTransfers.length === 0 && reconciliation?.priorDistributionTransfers?.length)
          ? { deleteFields: [
            ...(cash === null && transfer === null && reconciliation?.observed ? ["observed" as const] : []),
            ...(personalCharges.length === 0 && reconciliation?.personalCardCharges?.length ? ["personalCardCharges" as const] : []),
            ...(priorTransfers.length === 0 && reconciliation?.priorDistributionTransfers?.length ? ["priorDistributionTransfers" as const] : []),
          ] }
          : {}),
        ...(businessStatement != null || sharedStatement != null || nextDueDate || previousDueDate !== nextDueDate || reconciliation?.cardStatement?.dueDateHistory?.length || reconciliation?.cardStatement?.confirmationRetirements?.length ? {
          cardStatement: {
            ...(sharedStatement != null ? { sharedCents: Math.round(sharedStatement * 100) } : {}),
            ...(businessStatement != null ? { businessCents: Math.round(businessStatement * 100) } : {}),
            ...((businessStatement != null || sharedStatement != null) ? {
              confirmedBy: statementAmountsChanged ? draftOwnerId ?? "" : reconciliation?.cardStatement?.confirmedBy ?? reconciliation?.updatedBy ?? draftOwnerId ?? "",
              confirmedAt: statementAmountsChanged ? savedAt : reconciliation?.cardStatement?.confirmedAt ?? reconciliation?.updatedAt ?? savedAt,
            } : {}),
            ...(nextDueDate ? { dueDate: nextDueDate } : {}),
            ...(reconciliation?.cardStatement?.confirmationRetirements?.length ? { confirmationRetirements: reconciliation.cardStatement.confirmationRetirements } : {}),
            ...((reconciliation?.cardStatement?.dueDateHistory?.length || previousDueDate !== nextDueDate) ? {
              dueDateHistory: [
                ...(reconciliation?.cardStatement?.dueDateHistory ?? []),
                ...(previousDueDate !== nextDueDate ? [{
                  event: nextDueDate ? "due_date_changed" as const : "due_date_removed" as const,
                  previousDueDate,
                  nextDueDate,
                  ...(dueDateChangeReason ? { reason: dueDateChangeReason } : {}),
                  changedBy: draftOwnerId ?? "",
                  changedAt: savedAt,
                }] : []),
              ],
            } : {}),
          },
        } : {}),
        sourceFingerprint: collectionsSourcesFingerprint(close),
        revision: reconciliation?.revision ?? 0,
        updatedBy: draftOwnerId ?? "",
        updatedAt: savedAt,
      });
      setReconciliation(saved);
      recordSavedReconciliation(saved);

      setReconLoadedId(request);
      setDueDateChangeReason("");
    } catch (error) {
      setReconSaveError(error instanceof Error ? error.message : "No se pudo guardar la conciliación.");
    } finally {
      setSavingRecon(false);
    }
  }

  async function retireStatementConfirmation() {
    if (!activeStore || !reconciliation || !statementRetirementReason.trim()) return;
    const statement = reconciliation.cardStatement;
    if (typeof statement?.businessCents !== "number" && typeof statement?.sharedCents !== "number") return;
    const retiredAt = new Date().toISOString();
    setSavingRecon(true);
    setReconSaveError(null);
    try {
      const saved = await saveCloseReconciliation({
        ...reconciliation,
        cardStatement: {
          ...(statement.dueDate ? { dueDate: statement.dueDate } : {}),
          ...(statement.dueDateHistory?.length ? { dueDateHistory: statement.dueDateHistory } : {}),
          confirmationRetirements: [
            ...(statement.confirmationRetirements ?? []),
            {
              event: "statement_confirmation_retired",
              ...(typeof statement.sharedCents === "number" ? { previousSharedCents: statement.sharedCents } : {}),
              ...(typeof statement.businessCents === "number" ? { previousBusinessCents: statement.businessCents } : {}),
              previousConfirmedBy: statement.confirmedBy ?? reconciliation.updatedBy,
              previousConfirmedAt: statement.confirmedAt ?? reconciliation.updatedAt,
              reason: statementRetirementReason.trim(),
              retiredBy: draftOwnerId ?? "",
              retiredAt,
            },
          ],
        },
        revision: reconciliation.revision,
        updatedBy: draftOwnerId ?? "",
        updatedAt: retiredAt,
      });
      setReconciliation(saved);
      recordSavedReconciliation(saved);
      setCardStatementText("");
      setSharedCardStatementText("");
      setStatementRetirementOpen(false);
      setStatementRetirementReason("");
      setReconLoadedId(request);
    } catch (error) {
      setReconSaveError(error instanceof Error ? error.message : "No se pudo retirar la confirmación.");
    } finally {
      setSavingRecon(false);
    }
  }

  const resultCents = close.operatingResultCents;
  const sealedCloseReadFailed = sources?.existing.status === "rejected";
  const sealedCloseResultAvailable = hasCompleteSealedTotals(existingClose);
  const sealedCloseResultUnavailable = sealedCloseReadFailed
    || (existingClose != null && !sealedCloseResultAvailable);
  const displayedResultCents = sealedCloseResultAvailable
    ? existingClose!.totals.operatingResultCents!
    : resultCents;
  // #455 r2 (revisión): a partial estimate is indeterminate — even a positive
  // result gets the NEUTRAL tone while a cost is missing.
  const resultTone = sealedCloseResultUnavailable ? "default"
    : !existingClose && !figuresReady ? "default"
    : displayedResultCents < 0 ? "danger"
      : displayedResultCents > 0 && (existingClose !== null || !close.costCoverage.partialByMissingCost) ? "success"
        : "default";
  // #794 composition: divergence and pending-correction notices are facts
  // about the period, visible even when the sealed version lacks verifiable
  // totals — no sealed amounts, reparto CTAs or authorization travel with them.
  // #633 B1 (devolución 13-dic): the sealed version is only compared against
  // COMPLETE live reads — a failed/loading source must read as "verification
  // unavailable", never as a fabricated divergence from empty inputs.
  const liveSourcesComplete = !loading && !sourcesIssue;
  const sealedCloseNotices = (
    <>
      {(liveSourcesComplete && (typeof existingClose?.fingerprint === "string"
        ? existingClose.fingerprint !== snapshotFingerprint(close)
        : Object.entries({
            salesCents: close.salesCents,
            costCents: close.costCents,
            expensesCents: close.expensesCents,
            operatingResultCents: close.operatingResultCents,
            collectionsCents: close.collectionsCents,
          }).some(([key, live]) => {
            const sealed = existingClose?.totals[key as keyof ExistingClose["totals"]];
            return typeof sealed === "number" && sealed !== live;
          }))) && (
        <p className="text-xs text-warning mt-2">
          Los datos actuales del periodo difieren de esta versión sellada. Revisa el impacto y registra una corrección
          nueva si corresponde; este cierre y sus importes no se editan.
        </p>
      )}
      {existingClose && !liveSourcesComplete && (
        <div className="text-xs text-warning mt-2 space-y-1">
          <p>
            Verificación no disponible: no se pudieron leer todas las fuentes del periodo, así que esta versión sellada
            no se puede comparar con los datos actuales. No se afirma ninguna diferencia. Usa «Reintentar fuentes» más
            abajo para volver a verificar.
          </p>
        </div>
      )}
      {pendingOriginAdjustments.length > 0 && (
        <p className="text-xs text-warning mt-2">
          {pendingOriginAdjustments.length === 1 ? "Hay una corrección" : `Hay ${pendingOriginAdjustments.length} correcciones`} pendiente(s)
          {" "}de aplicar desde este periodo. La versión sellada sigue intacta.
        </p>
      )}
    </>
  );
  const savedView = reconcileCollections({
    registered: close.collectionsByMedium,
    observed: verifiedReconciliation?.observed ?? {},
    personalCardCharges: verifiedReconciliation?.personalCardCharges ?? [],
    priorDistributionTransfers: verifiedReconciliation?.priorDistributionTransfers ?? [],
    distributions: distributions.filter((doc) => doc.storeId === activeStoreId),
  });
  const verified = !loading && !sourcesIssue && !reconciliationStale && distributionsLoaded && !distributionsFailed;
  // #968: "current" means the review is anchored to live reads and the
  // distribution links resolve — evidence gaps (undated collections,
  // unconfirmed periods, notes) are notices and never gate authorization.
  const reviewCurrent = verified && !!verifiedReconciliation && !savedView.unresolvedDistributionLinks.length &&
    !savedView.overattributedDistributionLinks.length;
  const reconciled = reviewCurrent && close.coverage.complete && official.impediments.length === 0 &&
    savedView.media.every((row) => row.status === "cuadra");
  const hasDifference = verified && savedView.media.some((row) => row.status === "diferencia_pendiente");
  // #633 B5 (devolución 13-dic): unknown is never zero — a FAILED distribution
  // verification degrades the header state; it can never read as «Periodo al día».
  const distributionsUnknown = !distributionsLoaded || distributionsFailed;
  const needsAttention = official.preparation === "requiere_atencion" || hasDifference || reconciliationStale || distributionsFailed;
  const preparationLabel = loading ? "Información no disponible"
    : official.preparation === "requiere_atencion" ? "Requiere atención"
    : hasDifference ? "Diferencia de cobros"
    : reconciliationStale ? "Cotejo desactualizado"
    : !isCurrentMonth && !reconciled ? "Cotejo pendiente"
    : distributionsUnknown ? "Verificación de repartos no disponible"
    : close.settlement && (close.settlement.advanceCents > 0 || close.settlement.receivablesCents > 0)
      ? "Seguimiento pendiente" : "Periodo al día";
  // Archived totals never borrow channel attribution or details from a live read.
  const sealed = sealedCloseResultAvailable && existingClose ? existingClose.totals : null;
  const flowTotals = sealed ? {
    salesCents: sealed.salesCents!, costCents: sealed.costCents!,
    grossMarginCents: sealed.salesCents! - sealed.costCents!,
    expensesCents: sealed.expensesCents!, operatingResultCents: sealed.operatingResultCents!,
  } : close;
  const incomplete = !sealed && (!liveSourcesComplete || !c.complete);
  const thirdPartyExcluded = c.thirdPartyCollections?.reduce((sum, row) => sum + row.amountCents, 0);
  const shippingExcluded = c.customerPaidShipping?.reduce((sum, row) =>
    sum + (row.excludedFromSales ? row.amountCents : 0), 0) ?? 0;
  const salesLabel = close.settlement ? "Ventas de pedidos liquidados y puntos" : "Ventas de productos entregados";
  // #968 (PO 27-dic): a pending state is now TECHNICAL ONLY — a failed read
  // or a non-integer figure. Evidence gaps no longer hide figures: the
  // registered-data arithmetic stays visible with «parcial» labels.
  const salesSourcesPending = !figuresReady || sources?.adjustments.status === "rejected";
  const salesPending = salesSourcesPending || !Number.isSafeInteger(close.salesCents);
  const shippingInReceipts = c.unreadableData.some(item => item.shippingChargeCents !== undefined);
  const costPending = !Number.isSafeInteger(close.costCents) || !figuresReady;
  const marginPending = salesPending || costPending || !Number.isSafeInteger(close.grossMarginCents);
  const expensesPending = !Number.isSafeInteger(close.expensesCents) || !figuresReady;
  // #903 (PO 21-dic): only FORMULA gaps hide the result — a cobro-only gap
  // (p. ej. una fecha por confirmar) never propagates uncertainty to the
  // ventas/costo/margen/gastos/resultado composition, which does not depend
  // on cobros.
  const formulaIncomplete = !sealed && (marginPending || expensesPending);
  // #968: a safe-integer composition is always presentable — the registered-
  // data result. Gaps only add «parcial» labels; the figure never hides.
  const registeredDataResult = !sealed && !formulaIncomplete;
  const showFlow = !sealedCloseResultUnavailable && (sealed || (figuresReady && !formulaIncomplete)) && supportsFinancialFlow(flowTotals);
  const progress = !sourcesIssue && !existingClose && !loading && !sealedCloseResultUnavailable && formulaIncomplete && !!financial;
  const channels = close.salesByChannel.filter(channel => channel.totalCents > 0);
  const knownSales = progress && close.salesCents > 0
    && [close.salesCents, close.costCents, close.grossMarginCents, close.expensesCents, close.operatingResultCents].every(Number.isSafeInteger)
    && close.salesByChannel.every(channel => Number.isSafeInteger(channel.totalCents))
    && channels.reduce((sum, channel) => sum + channel.totalCents, 0) === close.salesCents;
  const partialCost = costPending && progress && Number.isSafeInteger(close.costCents) && close.details.costs.some(row => row.amountCents !== 0);
  const partialExpenses = expensesPending && progress && Number.isSafeInteger(close.expensesCents) && close.details.expenses.some(row => row.amountCents !== 0);
  // #903 (PO 21-dic): the motivo names the concrete accreditation gap —
  // cost evidence, expense evidence, or the pending partidas that define it.
  const missingResult = close.costCoverage.partialByMissingCost ? "Falta acreditar costos"
    : marginPending ? "Partidas pendientes de acreditar"
    : "Falta acreditar gastos";
  const awaitingReview = verified && !reviewing && canPrepareReconciliation && !loading && !paymentsFailed
    && !reconError && !reconciliationStale && !reconciliation && savedView.media.every(row => row.observedCents == null);
  const showChecks = isCurrentMonth && !existingClose && !incomplete && verified && !needsAttention && official.impediments.length === 0;
  // #903 (PO 21-dic): the running month and the concluded-but-unauthorized
  // month get DISTINCT headers — Fer must never read December's advance as a
  // finished result, nor November's pending close as a running month.
  const heroLabel = sealedCloseResultUnavailable ? "RESULTADO NO DISPONIBLE"
    : existingClose ? (existingClose.cutScope ? "RESULTADO OPERATIVO AUTORIZADO · CORTE ANTICIPADO" : "RESULTADO OPERATIVO AUTORIZADO")
    : formulaIncomplete ? (isCurrentMonth ? "AVANCE DEL MES" : "CIERRE POR PREPARAR")
    : reconciled ? "RESULTADO OPERATIVO CONCILIADO"
    : isCurrentMonth && registeredDataResult ? "RESULTADO OPERATIVO · CON DATOS REGISTRADOS"
    : displayedResultCents < 0 ? "PÉRDIDA OPERATIVA ESTIMADA" : "RESULTADO OPERATIVO ESTIMADO";

  const livePeriod = sources?.existing.status === "fulfilled" && existingClose === null;
  const showCutSources = livePeriod && ((!!detail && detail !== "collections" && detail !== "checks") || costDetailOpen);
  const cutReferences = useMemo(() => showCutSources && financial
    ? pointCutReferences(financial.pointOperations, activeStoreId) : null, [showCutSources, financial, activeStoreId]);
  const traceRows = (rows: CloseContribution[]): TraceRow[] => !cutReferences?.size ? rows : rows.map(row => {
    const cut = cutReferences.get(row.reference);
    // #980: a loose expense's human reference never attaches a cut.
    if (!cut || row.orderId || row.sourceId || row.expenseId || row.evidence !== "verified" || row.date !== cut.date) return row;
    // As in closeQueues, the shared list uses orderId to enable an action.
    // Only this view adapter carries it. Route cuts exclusively by their source.
    const concept = `${row.concept} · ${cut.label}`;
    return {
      ...row, cut, orderId: cut.corteId, concept, detail: concept, customerName: "Puntos de venta",
      reference: /^corte_/i.test(row.reference) ? row.reference : `Corte del ${formatDate(row.date)}`,
    };
  });
  const sourceActions = {
    hideDate: (row: TraceRow) => !!row.cut,
    verLabel: (row: TraceRow) => row.cut ? `Ver corte · ${row.concept}`
      : `Ver pedido ${row.reference}${detail === "sales" && row.customerName ? ` de ${row.customerName}` : ""}`,
    onVer: ({ cut, orderId }: TraceRow) => {
      if (cut) {
        if (!livePeriod) return;
        // #880: opened from the close, the ficha's «Volver» (history.back) returns here.
        navigate(`/ventas/puntos/${encodeURIComponent(cut.pointId)}?corte=${encodeURIComponent(cut.corteId)}`, { fromPointList: true });
      } else if (orderId) {
        setReturnOrigin(orderId, "/productos/cierre");
        navigate(`/pedidos/${encodeURIComponent(orderId)}/ver`);
      }
    },
  };
  const salesRows = traceRows(close.details.sales);
  const costRows = traceRows(close.details.costs);
  const expenseRows = traceRows(close.details.expenses);
  // #987: any source visited from the cost panel must reopen it on return.
  const visitCostSource = (row: TraceRow) => {
    markNavigatingFromPanel();
    sourceActions.onVer(row);
  };
  // #987: historical identity evidence — the order lines the close itself
  // consumed, projected for the cost breakdown (current catalog NEVER used).
  const costOrders: CostOrderMeta[] = storeOrders.map(order => ({
    id: order.id, folioLabel: orderFolioLabel(order), partner: !!order.partner,
    items: orderItems(order).map(item => ({
      productId: item.productId, variantId: item.variantId, variantColor: item.variantColor,
      variantSize: item.variantSize, productName: item.productName, quantity: item.quantity, cost: item.cost,
    })),
  }));
  const salesCuts = detail === "sales" ? salesRows.filter(row => row.cut).length : 0;
  const salesClients = salesCuts ? new Set(salesRows.filter(row => !row.cut && row.customerName &&
    row.customerName !== "Sin clienta").map(row => row.customerName)).size : 0;
  const salesSubtitle = `${salesLabel} · ${monthName} · hora Centro de México` +
    (thirdPartyExcluded ? ` · Cobros por cuenta de terceros excluidos de ventas: ${signedMoney(thirdPartyExcluded)}` : "") +
    (shippingExcluded ? ` · Envíos por cuenta de la clienta excluidos de ventas: ${signedMoney(shippingExcluded)}` : "");

  if (suspended) return null;
  return (
    <Screen className="px-3! py-4! md:px-7! md:py-6!">
      <header className="flex flex-col gap-2 mb-4 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="serif-display text-[1.7rem] md:text-[2.125rem] leading-tight font-semibold text-ink">Cierre mensual</h1>
          <div className="flex flex-wrap gap-2 items-center text-sm text-ink-soft">
            <span>{isCurrentMonth && !existingClose ? `Periodo en curso · Corte al ${formatDate(cdmxToday())} (CDMX)` : existingClose ? (sealed ? "Cerrado · importes de la versión sellada" : "Cierre registrado · versión incompleta") : "Mes concluido · Cierre no autorizado"}</span>
            {!existingClose && <Badge tone={needsAttention ? "warning" : loading || distributionsUnknown || (!isCurrentMonth && !reconciled) ? "neutral" : "success"}>{preparationLabel}</Badge>}
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 bg-surface rounded-xl shadow-card p-1" aria-label="Cambio de mes">
          <Button variant="ghost" aria-label="Mes anterior" className="min-w-10 text-xl!" onClick={() => setOffset((v) => v - 1)}>‹</Button>
          <strong className="first-letter:uppercase">{monthName}</strong>
          <Button variant="ghost" aria-label="Mes siguiente" className="min-w-10 text-xl!" disabled={offset >= 0} onClick={() => setOffset((v) => Math.min(0, v + 1))}>›</Button>
        </div>
      </header>
      <div className="space-y-4">
        <Card className="md:px-7 md:py-5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 mb-2 text-xs font-semibold tracking-wide text-on-surface-soft">
            <span>{heroLabel}</span>
            {showFlow && <span>MXN · Porcentajes sobre ventas</span>}
          </div>
          {showFlow ? (
            <FinancialFlow totals={flowTotals} channels={sealed ? undefined : close.salesByChannel}
              salesLabel={sealed ? "Ventas selladas" : close.settlement ? "Ventas reconocidas" : salesLabel}
              onOpen={sealed ? undefined : onFlowOpen} />
          ) : knownSales ? (
            <FinancialFlow totals={close} channels={channels} onOpen={onFlowOpen}
              salesLabel={shippingInReceipts ? "Ventas registradas · por conciliar" : salesPending ? "Ventas acreditadas · parcial" : salesLabel}
              progress={{
                cost: partialCost ? "partial" : costPending ? "pending" : "known",
                expenses: partialExpenses ? "partial" : expensesPending ? "pending" : "known",
                marginPending, reason: missingResult,
                subtotal: isCurrentMonth ? "parcial" : "aritmético",
              }} />
          ) : (
            <p className={`serif-display tnum text-4xl leading-tight mt-1 ${resultTone === "success" ? "text-success" : resultTone === "danger" ? "text-danger" : "text-ink"}`}>
              {(loading && !sealed) || sealedCloseResultUnavailable ? "—" : formulaIncomplete ? missingResult : signedMoney(displayedResultCents)}
            </p>
          )}
          {!existingClose && !loading && !showFlow && !knownSales && (
            <div className="my-2">
              <FormulaRow label={salesLabel} cents={salesPending ? null : close.salesCents} onOpen={() => setDetail("sales")} />
              <FormulaRow label={partialCost ? "Costo acreditado · parcial" : "Costo de venta"} cents={costPending && !partialCost ? null : -close.costCents} signed onOpen={openCostDetail} />
              <FormulaRow label="Margen bruto" cents={marginPending ? null : close.grossMarginCents} strong onOpen={() => setDetail("margin")} />
              <FormulaRow label={partialExpenses ? "Gastos acreditados · parcial" : "Gastos operativos"} cents={expensesPending && !partialExpenses ? null : -close.expensesCents} signed onOpen={() => setDetail("expenses")} />
              <FormulaRow label="Resultado operativo" cents={formulaIncomplete ? null : close.operatingResultCents} strong onOpen={() => setDetail("result")} />
            </div>
          )}
          {!existingClose && !loading && !salesPending && (!paymentsFailed || !close.settlement) && close.salesCents === 0 && !close.details.sales.some(row => row.amountCents !== 0) && (
            <p className="text-sm text-on-surface-soft">{close.settlement
              ? "Todavía no hay ventas reconocidas por liquidación total en este periodo."
              : "Todavía no hay entregas verificadas en este periodo."}</p>
          )}
          {!existingClose && !loading && close.posventaAdjustmentCents !== 0 && (
            <p className="text-sm">Incluye {signedMoney(close.posventaAdjustmentCents)} de devoluciones y ajustes de posventa confirmados este mes.</p>
          )}
          {/* #865: ONE brief state phrase next to the figure; the policy
              detail lives in contextual help, never repeated as narrative. */}
          {(!incomplete || sealedCloseResultUnavailable) && <p className="text-sm text-on-surface-soft mt-2">
            {sealedCloseReadFailed
              ? "No se mostró el resultado porque no se pudo verificar la versión sellada."
              : sealedCloseResultUnavailable
                ? "No se mostró el resultado porque la versión sellada está incompleta."
              : existingClose
              ? "Autorizado para reparto · versión sellada."
              : incomplete ? null : "Cierra el mes y este monto queda autorizado para reparto."}{" "}
            <HelpTip label="Ayuda: cómo leer este resultado">
              {existingClose
                ? "Los cambios posteriores generan una versión nueva; este importe no se edita."
                : "Cerrar fija esta cifra como base del reparto. Costo y gastos cuentan en su fecha efectiva; los cobros van por separado."}
            </HelpTip>
          </p>}
          {!existingClose && !loading && (close.settlement || isCurrentMonth) && <p className="mt-1 text-xs text-on-surface-soft">
            {close.settlement ? "Base de cálculo: ventas reconocidas al liquidar totalmente el pedido y cortes de puntos." : isCurrentMonth ? "Vista preliminar del mes en curso." : null}
          </p>}
        </Card>

        {/* #633 B1 (devolución 13-dic): source failures and the retry surface
            for SEALED periods too — hiding them behind !existingClose let a
            failed read look like a fabricated divergence. */}
        {sources && sourcesIssue && !paymentsFailed && (
          <Card><p role="alert">{sourcesIssue}</p><Button onClick={() => setRetry((attempt) => attempt + 1)}>Reintentar fuentes</Button></Card>
        )}
        {paymentsFailed && (
          <Card className="bg-terracotta-soft/60! ring-terracotta/20">
            <p className="text-sm font-semibold text-terracotta">No se pudieron cargar los cobros.</p>
            <p className="text-xs text-on-surface-soft">
              {close.settlement ? "No se pudo comprobar la liquidación de los pedidos." : "Las ventas por entrega se muestran por separado."} Los cobros de este mes quedan como no disponibles.
              Revisa tu conexión e inténtalo de nuevo.
            </p>
            <Button onClick={() => setRetry((attempt) => attempt + 1)}>Reintentar fuentes</Button>
          </Card>
        )}
        {adjustmentsFailed && (
          <Card className="bg-terracotta-soft/60! ring-terracotta/20">
            <p className="text-sm font-semibold text-terracotta">No se pudieron verificar los ajustes pendientes.</p>
            <p className="text-xs text-on-surface-soft">Vuelve a entrar antes de confirmar el cierre de este periodo.</p>
          </Card>
        )}
        <div className={!existingClose && !(reviewing && canPrepareReconciliation) ? "grid gap-4 items-start lg:grid-cols-2" : "grid gap-4"}>
        <div className="space-y-4">
        {/* #458: Revisión antes de cerrar — the formal act, owner-only. */}
        {official.state === "cerrado" && existingClose && !hasCompleteSealedTotals(existingClose) ? (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Cierre anterior incompleto</h3>
            <p className="text-sm text-on-surface-soft mt-1">
              La versión {existingClose.version} no contiene cobertura y totales verificables; no se muestran importes ni se habilita el reparto.
            </p>
            {sealedCloseNotices}
          </Card>
        ) : official.state === "cerrado" && existingClose ? (
          <Card>
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="text-sm font-semibold text-ink">
                Cerrado <Badge tone="success">versión {existingClose.version}</Badge>
              </h3>
              <Button size="sm" variant="secondary" onClick={() => navigate("/productos/reparto")}>
                Ir a reparto de utilidades
              </Button>
            </div>
            {existingClose.reconciliationPending && (
              <div className="mt-2 space-y-1 text-sm">
                <p className="font-semibold">Conciliación pendiente al autorizar</p>
                {existingClose.collectionReview?.media.map((row) => (
                  <p key={row.medium} className="tnum">
                    {row.label} · Registrado {signedMoney(row.registeredCents)} · Observado {row.observedCents === null ? "—" : signedMoney(row.observedCents)}
                    {row.differenceCents !== null && ` · Diferencia ${signedMoney(row.differenceCents)}`}
                  </p>
                ))}
                {existingClose.collectionReview?.current === false && <p>El cotejo no estaba verificado para estas fuentes.</p>}
              </div>
            )}
            {/* The SEALED amounts govern — the live preview never overwrites them. */}
            {!showFlow && <div className="mt-2 space-y-1">
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Ventas selladas</span>
                <span className="tnum">{formatMoneyExact(existingClose.totals.salesCents! / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Costo sellado</span>
                <span className="tnum">{formatMoneyExact(existingClose.totals.costCents! / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Utilidad bruta sellada</span>
                <span className="tnum">{signedMoney(existingClose.totals.salesCents! - existingClose.totals.costCents!)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Gastos sellados</span>
                <span className="tnum">{formatMoneyExact(existingClose.totals.expensesCents! / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm font-semibold border-t border-rule pt-1">
                <span className="text-ink">Resultado sellado</span>
                <span className="tnum">{formatMoneyExact(existingClose.totals.operatingResultCents! / 100)}</span>
              </div>
            </div>}
            <div className="mt-3 flex items-baseline justify-between gap-2 text-sm">
              <span className="text-on-surface-soft">Cobros sellados</span>
              <span className="tnum">{signedMoney(existingClose.totals.collectionsCents!)}</span>
            </div>
            {distributionsLoaded ? (
              sealedPeriodDistributions.length > 0 ? (
                <p className="text-sm mt-2">
                  Reparto autorizado: <span className="tnum font-semibold">{formatMoneyExact(sealedPeriodDistributedCents / 100)}</span>
                  {sealedPeriodDistributions.length > 1 ? ` · ${sealedPeriodDistributions.length} autorizaciones` : ""}.
                </p>
              ) : (
                <p className="text-xs text-on-surface-soft mt-2">No hay un reparto autorizado ligado a esta versión del cierre.</p>
              )
            ) : distributionsFailed ? (
              <p role="alert" className="text-xs text-danger mt-2">No se pudo verificar si esta versión del cierre tiene un reparto autorizado.</p>
            ) : null}
            {/* Divergence and pending corrections — shared with the incomplete-close view. */}
            {sealedCloseNotices}
            <p className="text-xs text-on-surface-soft mt-1">
              Autorizado por {ownerName || "la dueña"} el {official.closedAt?.slice(0, 10)}. Los importes de esta versión son
              inmutables; correcciones posteriores generan una nueva versión, nunca editan ésta.
            </p>
          </Card>
        ) : (
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="serif-display text-2xl font-semibold text-ink">{pendings.length ? (isCurrentMonth ? "Preparación del periodo" : "Información que requiere revisión") : isCurrentMonth ? "Preparación para cierre" : "Revisión antes de cerrar"}</h3>
            </div>
            {loading ? (
              <p role="status" className="text-xs text-on-surface-soft mt-1">La información financiera todavía no está disponible. No se confirma preparación ni se habilita el cierre.</p>
            ) : official.impediments.length > 0 ? (
              <div className="mt-2 space-y-1">
                {pendings.map(item => (
                  <div key={item.label} className="flex items-center justify-between gap-2 py-1 text-sm border-b border-rule">
                    <span>{item.count} {item.label}</span>
                    {item.onOpen && <Button size="sm" variant="ghost" onClick={item.onOpen}>{item.actionLabel}</Button>}
                  </div>
                ))}
                {official.impediments.map(item =>
                  <p key={item.reason} className="text-sm">{item.reason}</p>)}
              </div>
            ) : (
              <>
                {isOwner && official.canClose ? (
                  <div className="mt-2">
                    <p className="text-xs text-on-surface-soft">
                      {isCurrentMonth
                        ? `Corte anticipado: se cierra con lo registrado hasta hoy (${formatDate(cdmxToday())}, hora CDMX). Lo que ocurra después queda en una corrección nueva sobre esta base.`
                        : reconciled ? "Periodo íntegro y verificado." : "El cálculo cumple las condiciones de cierre. El cotejo de cobros sigue pendiente."}{" "}
                      Al cerrar, esta cifra queda fija como base; el reparto se hace desde Reparto de utilidades.
                    </p>
                    {official.notices.length > 0 && (
                      <p className="text-xs text-on-surface-soft mt-1">
                        Con datos registrados: {official.notices.length === 1 ? "hay 1 nota informativa" : `hay ${official.notices.length} notas informativas`} —{" "}
                        {official.notices[0].reason} {official.notices.length > 1 ? "(y otras)." : ""}
                      </p>
                    )}
                    <Button className="mt-2" onClick={() => setReviewed(readyReview)}>
                      {isCurrentMonth ? `Cerrar ${close.monthLabel} · corte anticipado` : `Cerrar ${close.monthLabel}`}
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-on-surface-soft mt-1">
                    Periodo verificado. Solo la dueña de la tienda puede confirmar este cierre.
                  </p>
                )}
                {/* #968: evidence gaps are consultable secondary information —
                    the queues stay reachable without a blocking semaphore. */}
                {!loading && pendings.length > 0 && (
                  <div className="mt-3">
                    <h4 className="text-xs font-semibold tracking-wide text-on-surface-soft">Datos pendientes de acreditar · informativo</h4>
                    <div className="mt-1 space-y-1">
                      {pendings.map(item => (
                        <div key={item.label} className="flex items-center justify-between gap-2 py-1 text-sm border-b border-rule">
                          <span>{item.count} {item.label}</span>
                          {item.onOpen && <Button size="sm" variant="ghost" onClick={item.onOpen}>{item.actionLabel}</Button>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
            {close.settlement && !loading && (
              <div className="mt-3">
                <FormulaRow label="Anticipos en pedidos por liquidar" cents={close.settlement.advanceCents} />
                <FormulaRow label="Cuentas por cobrar acreditadas" cents={close.settlement.receivablesCents} />
                {close.settlement.refundExposureCents > 0 && (
                  <FormulaRow label="Cobros de cancelaciones por conciliar" cents={close.settlement.refundExposureCents} />
                )}
                {close.settlement.equipmentCents > 0 && (
                  <FormulaRow label="Equipo incluido en gastos" cents={close.settlement.equipmentCents} />
                )}
                {close.settlement.packagingPurchasesCents > 0 && (
                  <FormulaRow label="Compras de empaque incluidas en gastos" cents={close.settlement.packagingPurchasesCents} />
                )}
                {close.settlement.pendingExpensesCents > 0 && (
                  <FormulaRow label="Gastos pendientes de acreditar" cents={close.settlement.pendingExpensesCents} />
                )}
              </div>
            )}

            {close.settlement?.reconciliationNotes?.map((item) => (
              <p key={item.reference} className="text-sm text-on-surface-soft">{item.reason}</p>
            ))}

            {c.purchaseTicketsWithoutMethod.length > 0 && <Button variant="ghost" size="sm" onClick={() => setTicketsOpen(true)}>
              Forma de pago · {c.purchaseTicketsWithoutMethod.length} por clasificar · No bloquea el cierre
            </Button>}
            {showChecks && <Button className="mt-3" variant="secondary" onClick={() => setDetail("checks")}>Ver validaciones</Button>}
            {/* #594: a refusal reads where the operator is looking — inside the
                confirmation while it stays open, on the card once it closed. */}
            {closeError && !confirmClose && <p role="alert" className="text-xs text-danger mt-2">{closeError}</p>}
          </Card>
        )}

        </div>
        {!existingClose && <>
        {/* Collections: a DIFFERENT flow — money received in the period, never
            an extra profit line inside the formula. */}
        <section aria-label="Cobros y conciliación" className="rounded-card shadow-card ring-1 ring-edge bg-surface [&>div]:shadow-none [&>div]:ring-0 [&>div:last-child]:pt-0">
        <Card className="pb-1!">
          <Button variant="ghost" full disabled={loading || paymentsFailed} onClick={() => setDetail("collections")}
            className="flex flex-wrap items-center justify-between gap-2 px-0! py-0! text-left text-base! text-ink!">
            <span>Cobros del mes</span>
            <strong className="serif-display tnum text-xl md:text-2xl">
              {loading ? "—" : paymentsFailed ? "no disponibles" : formatMoneyExact(close.collectionsCents / 100)}<span aria-hidden="true"> ›</span>
            </strong>
          </Button>
          <p className="text-sm text-on-surface-soft mt-2">
            Por fecha de cobro, incluidos los anticipos.{" "}
            <HelpTip label="Ayuda: cobros del periodo">
              Los cobros no son ganancia: la venta se reconoce al liquidar totalmente el pedido; el cobro se registra en su fecha real, aunque sea de otro mes o un anticipo.
            </HelpTip>
          </p>
        </Card>
        {/* #631: guided collections reconciliation — registered vs observed per
            medium. A difference STAYS a difference; personal card charges and
            prior-distribution transfers annotate without inventing moves. */}
        <Card>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">Conciliación de cobros</h3>
              {reviewing && canPrepareReconciliation && (
                <Button size="sm" variant="secondary" disabled={savingRecon} onClick={() => setStatementImportOpen(true)}>
                  Importar estado de cuenta
                </Button>
              )}
            </div>
        {c.unconfirmedCollections.length > 0 && (
          <div className="mt-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-ink">Cobros sin periodo confirmado</h3>
                <p className="text-xs text-on-surface-soft">
                  {c.unconfirmedCollections.length} {c.unconfirmedCollections.length === 1 ? "cobro conserva" : "cobros conservan"} su importe. No se asignan a ningún periodo hasta contar con evidencia verificable.
                </p>
              </div>
              <Button size="sm" variant="secondary" onClick={() => setQueue("cobros")}>Revisar cobros</Button>
            </div>
          </div>
        )}
            {!reviewing && canPrepareReconciliation && <div className="mt-2 divide-y divide-rule text-xs">
              {savedView.media.map((row) => (
                <div key={row.medium} className="grid grid-cols-2 gap-2 py-2 text-sm">
                  <strong>{row.label}</strong>
                  <span className="text-right tnum"><span className={awaitingReview ? "sr-only" : undefined}>Registrado </span>{loading || paymentsFailed ? "—" : signedMoney(row.registeredCents)}</span>
                  {!awaitingReview && <>
                  <span className="tnum">Observado {reconError || loading || row.observedCents == null ? "—" : signedMoney(row.observedCents)}</span>
                  <span className="text-right tnum">{loading || paymentsFailed || reconError ? "Por verificar" : row.observedCents == null ? "Sin cotejar" :
                    !verified ? "Por verificar" : row.status === "cuadra" ? "Cuadra" : "Diferencia " + signedMoney(row.differenceCents ?? 0) +
                      (row.attributedCents ? " · reparto previo " + signedMoney(row.attributedCents) : "")}</span>
                  </>}
                </div>
              ))}
            </div>}
            {!reviewing && canPrepareReconciliation && verifiedReconciliation && !reconciliationStale && <p className="text-xs text-on-surface-soft">Guardada · revisión {verifiedReconciliation.revision}</p>}
            {canPrepareReconciliation && !reviewing && (distributionsFailed || reconError) && (
              <p role="alert" className="text-sm text-danger">No se pudo verificar el cotejo. Revisa las fuentes antes de confirmar importes.</p>
            )}
            {reconciliationStale && !reviewing && <p className="text-sm text-warning">Invalidada · los cobros cambiaron después de cotejarse. Revisa los importes registrados.</p>}
            {canPrepareReconciliation && <Button full className="mt-3" size="sm" variant={reviewing ? "secondary" : "primary"} onClick={() => setReviewing(!reviewing)}>{reviewing ? "Ocultar captura" : "Revisar conciliación"}</Button>}
            {awaitingReview && <p className="text-center text-sm text-ink-soft mt-2">Sin cotejar</p>}
            {(reviewing || !canPrepareReconciliation) && <section aria-label="Detalle de conciliación" className="mt-3 border-t border-rule pt-3 max-w-2xl">
            <p className="text-xs text-on-surface-soft mt-0.5">
              Compara con tu arqueo o estado de cuenta; una diferencia queda pendiente, no se clasifica sola.
            </p>
            {reconError && <p role="alert" className="text-sm text-danger mt-2">No se pudo cargar la conciliación del periodo.</p>}
            <div className="mt-2 space-y-2">
              {reconciliationView.media.map((row) => (
                <div key={row.medium} className="grid grid-cols-[minmax(0,1fr)_9rem_auto] items-end gap-3 border-b border-rule/60 pb-2 last:border-0">
                  <div>
                    <p className="text-sm text-ink">{row.label}</p>
                    <p className="text-xs text-on-surface-soft">Registrado: <span className="tnum">{loading || paymentsFailed ? "—" : formatMoneyExact(row.registeredCents / 100)}</span></p>
                  </div>
                  {canPrepareReconciliation ? (
                    <TextField
                      label={`Observado (${row.label.toLowerCase()})`}
                      inputMode="decimal"
                      placeholder="0.00"
                      value={row.medium === "cash" ? observedCashText : observedTransferText}
                      onChange={(event) => (row.medium === "cash" ? setObservedCashText(event.target.value) : setObservedTransferText(event.target.value))}
                    />
                  ) : (
                    <p className="text-xs tnum text-on-surface-soft pb-2">
                      Observado: {row.observedCents === null ? "sin cotejar" : formatMoneyExact(row.observedCents / 100)}
                    </p>
                  )}
                  <span className="pb-2 text-xs">
                    {!loading && !paymentsFailed && distributionsLoaded && !distributionsFailed && row.status === "cuadra" && <Badge tone="success">{row.attributedCents > 0 ? `cuadra · ${signedMoney(row.attributedCents)} de repartos previos` : "cuadra"}</Badge>}
                    {!loading && !paymentsFailed && distributionsLoaded && !distributionsFailed && row.status === "diferencia_pendiente" && <Badge tone="warning">diferencia {row.differenceCents == null ? "—" : signedMoney(row.differenceCents)}{row.attributedCents > 0 ? ` · ${signedMoney(row.attributedCents)} de repartos previos` : ""}</Badge>}
                    {!distributionsLoaded && <Badge>Verificando repartos previos…</Badge>}
                    {row.status === "sin_cotejar" && <Badge>sin cotejar</Badge>}
                  </span>
                </div>
              ))}
              {!canPrepareReconciliation && (
                <div className="mt-2 rounded-md bg-surface-muted p-3 text-xs text-on-surface-soft">
                  <p>Tu cuenta no figura como integrante de esta tienda. La conciliación la puede preparar la dueña o una persona integrante.</p>
                  <p className="mt-1">Pide a la dueña que invite tu cuenta desde Configuración de tienda, sección Miembros.</p>
                  <p className="mt-1">El cierre oficial y el reparto siguen reservados a la dueña.</p>
                </div>
              )}
              {distributionsFailed && (
                <p role="alert" className="text-xs text-danger">
                  No se pudieron verificar repartos previos; la conciliación no se puede dar por confirmada ni guardar.
                </p>
              )}
              {close.collectionsByMedium.undatedCents > 0 && (
                <p className="text-xs text-on-surface-soft">
                  Cobros «Fecha por confirmar» por {formatMoneyExact(close.collectionsByMedium.undatedCents / 100)} quedan fuera del cotejo hasta registrar su fecha.
                </p>
              )}
              {(close.collectionsByMedium.adjustmentsCents ?? 0) !== 0 && (
                <p className="text-xs text-on-surface-soft">
                  Cobros o ajustes sin medio confirmado por {signedMoney(close.collectionsByMedium.adjustmentsCents)} participan en el total registrado.
                </p>
              )}
              {reconciliationView.notes
                .filter((note) => note.includes("reparto") || note.includes("sin medio confirmado"))
                .map((note) => (
                  <p key={note} className="text-xs text-on-surface-soft">{note}</p>
                ))}
            </div>

            {canPrepareReconciliation && (
              <div className="mt-3 space-y-2">
                <p className="text-sm font-semibold text-ink">Cargo personal de la tarjeta</p>
                <PersonalChargeForm onAdd={(charge) => setPersonalCharges((prev) => [...prev, charge])} />
                {personalCharges.map((charge) => (
                  <p key={charge.id} className="text-xs text-on-surface-soft">
                    {formatDate(charge.date)} · <span className="tnum">{formatMoneyExact(charge.amountCents / 100)}</span> fuera de gastos de tienda — {charge.motive}
                  </p>
                ))}
                {reconciliationView.personalCardChargesCents > 0 && (
                  <p className="text-xs text-on-surface-soft">
                    Total personal: <span className="tnum">{formatMoneyExact(reconciliationView.personalCardChargesCents / 100)}</span>
                  </p>
                )}

                <p className="pt-2 text-sm font-semibold text-ink">Estado de la tarjeta compartida</p>
                <p className="text-xs text-on-surface-soft">
                  Lo que no sea negocio queda «sin clasificar»: ni deuda de la tienda ni gasto personal.
                </p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  <TextField
                    label="Total del estado compartido (opcional)"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={sharedCardStatementText}
                    onChange={(event) => setSharedCardStatementText(event.target.value)}
                  />
                  <TextField
                    label="Negocio en el estado (opcional)"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={cardStatementText}
                    onChange={(event) => setCardStatementText(event.target.value)}
                  />
                  {(typeof reconciliation?.cardStatement?.sharedCents === "number" || typeof reconciliation?.cardStatement?.businessCents === "number") && (
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-soft sm:col-span-3">
                      <p>
                        Confirmado actualmente: {typeof reconciliation.cardStatement.sharedCents === "number" ? `compartido ${formatMoneyExact(reconciliation.cardStatement.sharedCents / 100)}` : ""}
                        {typeof reconciliation.cardStatement.sharedCents === "number" && typeof reconciliation.cardStatement.businessCents === "number" ? " · " : ""}
                        {typeof reconciliation.cardStatement.businessCents === "number" ? `negocio ${formatMoneyExact(reconciliation.cardStatement.businessCents / 100)}` : ""}
                      </p>
                      <Button size="sm" variant="ghost" disabled={savingRecon} onClick={() => { setStatementRetirementReason(""); setStatementRetirementOpen(true); }}>Retirar confirmación de importes</Button>
                    </div>
                  )}
                  <TextField
                    label="Fecha límite de pago (del estado de cuenta)"
                    type="date"
                    value={dueDateText}
                    onChange={(event) => { setDueDateText(event.target.value); setDueDateChangeReason(""); }}
                  />
                  {reconciliation?.cardStatement?.dueDate && (
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-soft sm:col-span-3">
                      <span>Fecha límite confirmada: {formatDate(reconciliation.cardStatement.dueDate)}</span>
                      <Button size="sm" variant="ghost" onClick={() => { setDueDateRemovalReason(""); setDueDateRemovalOpen(true); }}>Quitar fecha confirmada</Button>
                    </div>
                  )}
                </div>

                <p className="pt-2 text-sm font-semibold text-ink">Transferencia de reparto previo</p>
                <PriorTransferForm onAdd={(transfer) => setPriorTransfers((prev) => [...prev, transfer])} />
                {priorTransfers.map((transfer) => (
                  <p key={transfer.id} className="text-xs text-on-surface-soft">
                    {formatDate(transfer.date)} · <span className="tnum">{formatMoneyExact(transfer.amountCents / 100)}</span> de un reparto previo
                    {transfer.distributionId ? ` (${transfer.distributionId})` : ""} — no es gasto ni venta de este periodo.
                  </p>
                ))}
              </div>
            )}

            {canPrepareReconciliation && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={savingRecon || !!sourcesIssue || !distributionsLoaded || distributionsFailed || reconLoadedId !== request}
                  onClick={saveReconciliation}
                >
                  {savingRecon ? "Guardando…" : "Guardar conciliación"}
                </Button>
                {reconSaveError && <p role="alert" className="text-sm text-danger">{reconSaveError}</p>}
                {!reconSaveError && reconciliationStale && (
                  <p className="text-xs text-warning">
                    Invalidada · los cobros cambiaron después de cotejarse (revisión {reconciliation?.revision}). Vuelve a cotejar y guarda.
                  </p>
                )}
                {!reconSaveError && !reconciliationStale && reconciliation && (
                  <p className="text-xs text-on-surface-soft">Guardada · revisión {reconciliation.revision}</p>
                )}
              </div>
            )}
            </section>}
          </Card>
        </section>

        </>}
        </div>
        {!existingClose && <>
        <Dialog
          open={dueDateRemovalOpen}
          title="Quitar fecha límite confirmada"
          onClose={() => setDueDateRemovalOpen(false)}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDueDateRemovalOpen(false)}>Cancelar</Button>
              <Button
                disabled={!dueDateRemovalReason.trim()}
                onClick={() => {
                  setDueDateText("");
                  setDueDateChangeReason(dueDateRemovalReason.trim());
                  setDueDateRemovalOpen(false);
                }}
              >Confirmar retiro</Button>
            </div>
          )}
        >
          <p className="text-sm text-on-surface">La fecha se quitará al guardar la conciliación. La obligación y el importe reservado no cambian.</p>
          <TextField label="Motivo del retiro" value={dueDateRemovalReason} onChange={(event) => setDueDateRemovalReason(event.target.value)} />
        </Dialog>

        <StatementImportDialog
          open={statementImportOpen}
          period={periodKey}
          storeId={activeStoreId ?? ""}
          uidValue={draftOwnerId ?? ""}
          onClose={() => setStatementImportOpen(false)}
          onConfirmed={async (confirmedDoc) => { await saveStatementImport(confirmedDoc); }}
          candidates={matchCandidates}
        />

        <Dialog
          open={statementRetirementOpen}
          title="Retirar confirmación de importes"
          onClose={() => { if (!savingRecon) setStatementRetirementOpen(false); }}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" disabled={savingRecon} onClick={() => setStatementRetirementOpen(false)}>Cancelar</Button>
              <Button disabled={savingRecon || !statementRetirementReason.trim()} onClick={() => void retireStatementConfirmation()}>
                {savingRecon ? "Retirando…" : "Confirmar retiro"}
              </Button>
            </div>
          )}
        >
          <p className="text-sm text-on-surface">Se retirarán los importes activos, sin registrar un saldo de $0 ni borrar el historial. La obligación y la disponibilidad se recalcularán con la evidencia restante.</p>
          <TextField label="Motivo del retiro" value={statementRetirementReason} onChange={(event) => setStatementRetirementReason(event.target.value)} />
        </Dialog>


        {/* #630: the transition bases this period adopted — a visible note,
            never a pending nor a blocked close. */}
        {inheritedPieces > 0 && (
          <p className="text-xs text-on-surface-soft">
            {inheritedPieces} {inheritedPieces === 1 ? "línea usa el costo de catálogo como base heredada de transición" : "líneas usan el costo de catálogo como base heredada de transición"}
            (piezas registradas antes de la política de costos históricos). El detalle de costos muestra la base adoptada.
          </p>
        )}
        {correctablePaymentDates.length > 0 && (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Fechas confirmadas de cobro</h3>
            <p className="mt-1 text-xs text-on-surface-soft">Si la evidencia requiere corregirse, agrega una revisión nueva; la confirmación anterior se conserva.</p>
            <div className="mt-3 space-y-2">
              {correctablePaymentDates.map(({ confirmation, row }) => (
                <div key={confirmation.id} className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-ink">
                    {row.reference} · {formatDate(confirmation.date)} · {formatMoneyExact(confirmation.amountCents / 100)}
                  </p>
                  <Button size="sm" variant="secondary" onClick={() => openDateConfirmation(row)}>Corregir fecha confirmada</Button>
                </div>
              ))}
            </div>
          </Card>
        )}
        {pendingAdjustments.length > 0 && (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Correcciones pendientes</h3>
            <div className="mt-2 space-y-2">
              {pendingAdjustments.map((adjustment) => {
                const originPeriod = /__(\d{4}-\d{2})__v\d+$/.exec(adjustment.originCloseId)?.[1];
                const originOffset = originPeriod ? monthOffsetForKey(originPeriod) : null;
                return (
                  <div key={adjustment.id} className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <p className="text-sm text-ink">Ajuste pendiente de aplicar · {signedMoney(adjustment.differenceCents)}</p>
                      <p className="text-xs text-on-surface-soft">
                        {adjustment.appliesTo ? `Previsto para ${monthLabelForKey(adjustment.appliesTo)}.` : "Sin periodo de aplicación asignado."}
                        {" "}No modifica resultados ni cierres hasta su confirmación en un periodo abierto.
                      </p>
                    </div>
                    {originPeriod && originOffset !== null && (
                      <Button size="sm" variant="secondary" onClick={() => setOffset(originOffset)}>
                        Ver cierre de {monthLabelForKey(originPeriod)}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </Card>
        )}

        {/* #629 (PO 30-nov): legacy delivered orders promised to THIS month —
            their would-be figures read APART from the verified result, origin
            «promesa». Never counted, never presented as fact. */}
        {!loading && close.estimatedLegacyDeliveries.rows.length > 0 && (
          <Card>
            <p className="text-xs font-semibold tracking-wide text-on-surface-soft flex flex-wrap items-center gap-2">
              {close.settlement ? "REFERENCIA ESTIMADA DE PEDIDOS HEREDADOS" : "IMPACTO ESTIMADO DE PEDIDOS HEREDADOS"} <Badge>Referencia: fecha prometida</Badge>
            </p>
            <p className="tnum text-2xl leading-tight mt-1 text-ink">
              {close.estimatedLegacyDeliveries.salesCents === null
                ? close.settlement ? "valor por confirmar" : "ventas por confirmar"
                : signedMoney(close.estimatedLegacyDeliveries.salesCents)}
            </p>
            <p className="text-sm text-on-surface-soft mt-1">
              {close.estimatedLegacyDeliveries.rows.length === 1
                ? "1 pedido entregado antes de la evidencia de entregas"
                : `${close.estimatedLegacyDeliveries.rows.length} pedidos entregados antes de la evidencia de entregas`}
              {" con fecha prometida en este mes · Costo estimado: "}
              {close.estimatedLegacyDeliveries.costCents === null ? "pendiente de costo" : signedMoney(close.estimatedLegacyDeliveries.costCents)}.{" "}
              <HelpTip label="Ayuda: pedidos heredados">
                {close.settlement
                  ? "El importe es una referencia de entrega: no se reconoce como venta ni determina el mes comercial; la venta se reconoce al liquidarse totalmente el pedido."
                  : "El importe es una venta estimada, fuera del resultado verificado; la evidencia real determina su tratamiento según la política vigente."}
              </HelpTip>
            </p>
          </Card>
        )}

        </>}
        <Dialog
          open={confirmClose}
          title={`Confirmar cierre de ${close.monthLabel}`}
          onClose={() => setReviewed(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setReviewed(null)}>Cancelar</Button>
              <Button
                disabled={authorizing || !confirmClose}
                onClick={() => void confirmAuthorization()}
              >
                {authorizing ? "Autorizando…" : "Confirmar cierre"}
              </Button>
            </div>
          }
        >
          <p className="text-sm text-on-surface">
            Ventas {formatMoneyExact(close.salesCents / 100)} · Costo {formatMoneyExact(close.costCents / 100)} · Gastos{" "}
            {formatMoneyExact(close.expensesCents / 100)} · Resultado {formatMoneyExact(close.operatingResultCents / 100)} · Cobros{" "}
            {formatMoneyExact(close.collectionsCents / 100)}.
          </p>
          <p className="text-xs text-on-surface-soft mt-2">
            {isCurrentMonth && `Corte anticipado al ${formatDate(cdmxToday())} (CDMX): esta versión no incluye operaciones posteriores. `}
            {!reconciled && "Conciliación pendiente. El cierre no confirma los importes observados. "}
            Resultado calculado con los datos registrados. Cerrar fija una versión
            inmutable del periodo a tu nombre. No autoriza ni realiza un reparto; las correcciones posteriores generan
            versiones nuevas, nunca editan ésta.
          </p>
          {closeError && <p role="alert" className="text-sm text-danger mt-3">{closeError}</p>}
        </Dialog>

      </div>

      <Sheet open={showChecks && detail === "checks"} title="Validaciones del periodo" onClose={() => setDetail(null)}
        className="md:max-w-[35rem]!">
        <p className="text-sm text-on-surface-soft">{monthName} · {preparationLabel}</p>
        <p className="my-3">Si el mes terminara hoy, las validaciones actuales no muestran impedimentos financieros.</p>
        {close.settlement && (close.settlement.advanceCents > 0 || close.settlement.receivablesCents > 0) && (
          <p className="mb-3">Anticipos y saldos pendientes son seguimiento normal.</p>
        )}
        {pendings.length === 0 && <p>Sin pendientes detectados para este periodo.</p>}
        <p>{isCurrentMonth ? "El cierre puede hacerse en cualquier momento como corte anticipado; lo posterior queda en correcciones nuevas sobre esta base." : "Cerrar fija esta cifra como base del periodo."} El reparto se hace desde Reparto de utilidades.</p>
        <Button full variant="secondary" className="mt-4" onClick={() => setDetail(null)}>Volver al cierre</Button>
      </Sheet>

      <Sheet open={expenseEvidenceOpen && !existingClose} onClose={() => setExpenseEvidenceOpen(false)} title="Gastos sin periodo acreditado">
        {(() => {
          const folios = expenseFolios(c.unreadableExpenses.map(({ expenseId }) => expenseId));
          return c.unreadableExpenses.map(({expenseId, reason}) => {
          const expense = financial?.expenses.find(row => row.id === expenseId && row.storeId === activeStoreId);
          return <div key={expenseId} className="border-b border-rule py-2">
            <p className="font-semibold">{folios[expenseId] ?? `#${expenseId.slice(0, 6).toUpperCase()}`} · {expense?.description ?? "Gasto"}</p>
            <p>{reason}{expense && Number.isFinite(expense.amount) ? " · " + formatMoneyExact(expense.amount) : ""}</p>
          </div>;
          });
        })()}
      </Sheet>
      <Sheet open={ticketsOpen && !existingClose} onClose={() => setTicketsOpen(false)} title="Forma de pago por ticket">
        {c.purchaseTicketsWithoutMethod.map(ticket => <Button key={JSON.stringify([ticket.purchaseId, ticket.ticketId])}
          variant="ghost" full onClick={() => navigate(`/productos/compras?abrir=${encodeURIComponent(ticket.purchaseId)}&ticket=${encodeURIComponent(ticket.ticketId)}`)}>
          {ticket.label} · {ticket.ticketId} · {formatMoneyExact(ticket.amount)}
        </Button>)}
      </Sheet>
      {/* #456 drilldowns — the same-task detail for every figure. */}
      <Sheet
        className="flex flex-col overflow-hidden! md:max-w-[35rem]!" contentClassName="flex min-h-0 flex-col w-full"
        open={!existingClose && detail === "sales"} onClose={() => setDetail(null)}
        title={salesPending ? "Ventas · Incompleto" : "Ventas"}
      >
        {salesCuts > 0 ? (
          <BreakdownList {...sourceActions} partial={salesPending} subtitle={salesSubtitle}
            rows={salesRows.map(row => ({ ...row, detail: saleDetail(row) }))}
            groupBy="customer" groupCount={rows => groupSales(rows)[0].count}
            sortGroups={(a, b) => Number(["Puntos de venta", "Sin clienta"].includes(a.name)) -
              Number(["Puntos de venta", "Sin clienta"].includes(b.name)) || b.totalCents - a.totalCents || a.name.localeCompare(b.name)}
            hideDate={(row: TraceRow) => !!row.cut || saleDetail(row) !== row.concept || row.date.length === 7}
            footerSummary={({ rows }) => `${rows} ${rows === 1 ? "venta" : "ventas"}` +
              (salesClients ? ` · ${salesClients} ${salesClients === 1 ? "clienta" : "clientas"}` : "") +
              ` · ${salesCuts} ${salesCuts === 1 ? "corte" : "cortes"} de punto de venta — cuadra con la cifra del panel.`}
            rowNoun="venta" rowNounPlural="ventas" shownWord="mostradas" listLabel="Ventas del periodo" />
        ) : <SalesBreakdown partial={salesPending} rows={close.details.sales} subtitle={salesSubtitle} />}
      </Sheet>
      <CostBreakdownSheet
        open={costDetailOpen && !existingClose && !loading && !paymentsFailed}
        partial={costPending} onClose={closeCostDetail}
        title={costPending ? "Costo de venta · Incompleto" : "Costo de venta"}
        concept={c.customerPaidShipping?.length
          ? "Costo de los productos vendidos · excluye envíos pagados por la clienta"
          : "Costo de los productos vendidos"} period={monthName}
        restoreKey={costPanelKey} rows={costRows} orders={costOrders}
        sourceActions={{
          verLabel: (row) => row.cut ? `Ver corte · ${row.concept}` : `Ver pedido ${row.orderFolio ?? row.reference}${row.customerName ? ` de ${row.customerName}` : ""}`,
          onVer: visitCostSource,
        }}
      />
      <BreakdownSheet
        open={!existingClose && detail === "margin"} partial={marginPending} onClose={() => setDetail(null)}
        title={marginPending ? "Margen bruto · Incompleto" : "Margen bruto"}
        concept="Ganancia antes de gastos (ventas − costo)" period={monthName}
        rows={[...salesRows, ...costRows]} {...sourceActions} kindFilter groupBy="kind"
        rowNoun="movimiento" rowNounPlural="movimientos"
      />
      <BreakdownSheet
        open={!existingClose && detail === "expenses"} partial={expensesPending} onClose={() => setDetail(null)}
        title={expensesPending ? "Gastos operativos · Incompleto" : "Gastos operativos"}
        concept="Gastos operativos del mes · las comisiones retenidas reducen el resultado, no la caja" period={monthName}
        rows={expenseRows} {...sourceActions} groupBy="expenseClass"
        groupCount={(rows) => `${rows.length} ${rows.length === 1 ? "renglón" : "renglones"}`}
        rowNoun="gasto" rowNounPlural="gastos"
      />
      <BreakdownSheet
        open={!existingClose && detail === "result"} partial={formulaIncomplete} onClose={() => setDetail(null)}
        title={formulaIncomplete ? "Resultado operativo · Incompleto" : "Resultado operativo"}
        concept="Resultado operativo (ventas − costo − gastos)" period={monthName}
        rows={[...salesRows, ...costRows, ...expenseRows]} {...sourceActions} kindFilter groupBy="kind"
        rowNoun="movimiento" rowNounPlural="movimientos"
      />
      {/* #457 review queues — same task, filtered and searchable. */}
      <QueueSheet
        open={queue === "pedidos"}
        onClose={() => setQueue(null)}
        title="Pedidos entregados sin fecha"
        queue={queues.pedidosSinFecha}
        periodKey={periodKey}
        evidenceHint="Confirma qué piezas se entregaron y su fecha real (hoy o anterior) desde la consulta del pedido. Esa evidencia resuelve la excepción en su periodo."
      />
      <QueueSheet
        open={queue === "cobros"}
        onClose={() => setQueue(null)}
        title="Cobros sin fecha"
        queue={queues.cobrosSinFecha}
        periodKey={periodKey}
        confirmablePaymentIds={isOwner ? confirmablePaymentIds : undefined}
        onConfirmPaymentDate={isOwner ? openDateConfirmation : undefined}
        evidenceHint={!isOwner ? "Solo la dueña puede confirmar la fecha con evidencia. Pídele que la registre desde esta cola; la membresía permite preparar la conciliación, no alterar evidencia de cobro." : undefined}
      />
      <QueueSheet open={queue === "costo"} onClose={() => setQueue(null)} title={c.linesWithoutCost.some(item => item.unclassified) ? "Renglones por verificar" : "Productos sin costo"} queue={queues.sinCosto} periodKey={periodKey} />
      {/* #633 B3: every impediment button opens a sheet WITH its own rows. */}
      <QueueSheet open={queue === "evidencia"} onClose={() => setQueue(null)} title="Evidencia pendiente de verificar" queue={queues.evidenciaPendiente} periodKey={periodKey} />
      <QueueSheet open={queue === "cortes"} onClose={() => setQueue(null)} title="Cortes de puntos por verificar" queue={cutQueue} periodKey={periodKey} />

      <Dialog
        open={!!dateConfirmationRow}
        title="Confirmar fecha del cobro"
        onClose={() => setDateConfirmationRow(null)}
        footer={(
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={dateConfirmationSaving} onClick={() => setDateConfirmationRow(null)}>Cancelar</Button>
            <Button disabled={dateConfirmationSaving} onClick={() => void saveDateConfirmation()}>
              {dateConfirmationSaving ? "Guardando…" : "Guardar fecha confirmada"}
            </Button>
          </div>
        )}
      >
        <p className="text-sm text-on-surface">
          {dateConfirmationRow?.reference} · {dateConfirmationRow?.amountCents === undefined
            ? "importe desconocido"
            : formatMoneyExact(dateConfirmationRow.amountCents / 100)}
        </p>
        <p className="text-xs text-on-surface-soft mt-2">
          Captura la fecha que sustenta el comprobante. Se conserva el recibo y su importe; no se infiere la fecha por entrega ni se cambia el medio de pago.
        </p>
        <div className="mt-3 space-y-2">
          <TextField label="Fecha del cobro según evidencia" type="date" max={cdmxToday()} value={dateConfirmation} onChange={(event) => setDateConfirmation(event.target.value)} />
          <TextField label="Referencia de evidencia" placeholder="Folio o descripción breve" value={dateEvidenceRef} onChange={(event) => setDateEvidenceRef(event.target.value)} />
        </div>
        {dateConfirmationError && <p role="alert" className="text-sm text-danger mt-2">{dateConfirmationError}</p>}
      </Dialog>

      <BreakdownSheet
        open={!existingClose && detail === "collections" && !loading && !paymentsFailed} onClose={() => setDetail(null)}
        title="Cobros"
        concept="Dinero recibido durante el mes" period={monthName}
        rows={close.details.collections} rowNoun="cobro" rowNounPlural="cobros"
        summaryGroups={close.collectionGroups}
        excluded={close.details.excludedCollections}
      />
    </Screen>
  );
}
