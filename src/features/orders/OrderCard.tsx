import { useEffect, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  Badge,
  Button,
  Card,
  HelpTip,
  Money,
  PAYMENT_STATUS_TONE,
  ORDER_STATUS_TONE,
  StatRow,
  Sheet,
  TextArea,
  useToast,
} from "../../design-system";
import { editableQuote, partnerPercentLabel } from "../../lib/partner";
import { effectiveOrderStatus, orderDebtCents, orderFolioLabel, orderFolioLabelById, orderItems, orderTotals, paymentStatusForOrder } from "../../lib/orders";
import { cancelledRefundView } from "./payments";
import { cdmxToday } from "../../lib/monthlyClose";
import { incidentsSaleAdjustmentCents } from "../../lib/orderMoney";
import { shortageByDimension } from "../../lib/inventory";
import { orderHasDeliveryDiscrepancy } from "../../lib/cancelDeliveryConfirmation";
import { CONVERTED_ORDER_MESSAGE, ConvertedOrderError, StaleOrderError } from "../../app/firebase/firestoreData";
import { orderLineLabel, orderTicketData, orderTicketText, receiptFileName } from "./orderTicket";
import { OrderReceipt } from "./OrderReceipt";
import { orderProfitBreakdown } from "../../lib/saleProfit";
import { ORDER_STATUS_LABELS, PAYMENT_STATUS_LABELS, advancedMessage, nextActionVerb, advanceOrder } from "./orderStatus";
import { installmentPlanView } from "./installments";
import { OrderPaymentsSheet } from "./OrderPaymentsSheet";
import { IncidentSheet } from "./IncidentSheet";
import { DeliverySheet, deliveryProgressLabel } from "./DeliverySheet";
import { PrepareOrderDialog } from "./PrepareOrderDialog";
import { pendingDeliveries, effectiveDeliveryDate } from "../../lib/deliveries";
import { PackagingSheet } from "./PackagingSheet";
import { packagingPrepView } from "../../lib/packaging";
import { formatMoneyExact } from "../../lib/money";
import type { Order } from "../../types";

function isConfirmedConversionError(error: unknown): boolean {
  return error instanceof ConvertedOrderError || error instanceof StaleOrderError && Boolean(error.current?.convertedToPointId);
}

function orderMutationErrorMessage(error: unknown): string {
  if (error instanceof ConvertedOrderError || error instanceof StaleOrderError && error.current?.convertedToPointId) {
    return CONVERTED_ORDER_MESSAGE;
  }
  return error instanceof StaleOrderError ? error.message : "No se pudo actualizar el pedido.";
}

function appliedCreditOrigins(order: Order, orders?: readonly Order[]): string[] {
  const amountByOrigin = new Map<string, number>();
  for (const entry of order.creditLedger ?? []) {
    if (!entry.fromOrderId || !Number.isSafeInteger(entry.amountCents) || entry.amountCents <= 0) continue;
    const amount = entry.kind === "application" ? entry.amountCents : -entry.amountCents;
    amountByOrigin.set(entry.fromOrderId, (amountByOrigin.get(entry.fromOrderId) ?? 0) + amount);
  }
  return [...amountByOrigin]
    .filter(([, amount]) => amount > 0)
    .map(([originId]) => `#${orderFolioLabelById(orders, originId)}`);
}

export function OrderCard({ order, onEdit, showEditAction = true }: { order: Order; onEdit: () => void; showEditAction?: boolean }) {
  const { upsertOrder, registerOrderPayment, state, activeStore, payments, loadOrderPayments } = useStore();
  // #524: resolved point name for the converted-order badge.
  const pointName = (pointId: string) => state.points?.find((p) => p.id === pointId)?.name;
  const [ticketOpen, setTicketOpen] = useState(false);
  const [confirmedConvertedPointId, setConfirmedConvertedPointId] = useState<string | null>(null);
  const [paymentsOpen, setPaymentsOpen] = useState(false);
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  // #539 (QA verdict): in the list, «Preparar» also confirms before changing
  // an order — the same dialog as Inicio. One stray tap never advances it.
  const [prepareOpen, setPrepareOpen] = useState(false);
  const [packagingOpen, setPackagingOpen] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const toast = useToast();
  const displayOrder = confirmedConvertedPointId
    ? { ...order, convertedToPointId: order.convertedToPointId ?? confirmedConvertedPointId }
    : order;
  const isConverted = Boolean(displayOrder.convertedToPointId);
  const customer = state.customers.find((c) => c.id === order.customerId && c.storeId === order.storeId);
  // #563: does this order already have packaging records to consult? (A
  // converted order keeps the button ONLY in that case.)
  const consumptions = (state.expenses ?? []).flatMap((expense) =>
    expense.storeId === order.storeId
      ? (expense.supply?.consumptions ?? []).filter((entry) => entry.orderId === order.id)
        .map((entry) => ({ expenseId: expense.id, id: entry.id }))
      : []
  );
  const orderHasPackagingRecords = consumptions.length > 0;
  // #427 — preparation view: what this order's packaging still needs, derived
  // from the same consumption evidence the sheet uses. Planning estimates only;
  // the real charge is the consumption transaction's supplyChargeCents.
  const prepView = packagingPrepView({
    order,
    packaging: activeStore?.packaging,
    expenses: state.expenses ?? [],
    fallbackTier: customer?.assignedPriceTierId ?? activeStore?.defaultTierId,
  });
  const items = orderItems(order);
  const totals = orderTotals(order);
  const creditOrigins = appliedCreditOrigins(order, state.orders);
  const paymentStatus = paymentStatusForOrder(order);
  const status = effectiveOrderStatus(order);
  const pendingMaterials = prepView.lines.filter((line) => line.pendingUnits > 0);
  const supplyCharges = (order.saleExpenses ?? []).filter((charge) => charge.supplyConsumptionId);
  // B5 (devolución 13-dic): a negative amountCents would inflate the profit —
  // only finite non-negative integer charges reconcile.
  const chargesComplete = supplyCharges.length === consumptions.length && consumptions.every((entry) =>
    supplyCharges.some((charge) => charge.expenseId === entry.expenseId && charge.supplyConsumptionId === entry.id &&
      Number.isSafeInteger(charge.amountCents) && charge.amountCents >= 0));
  const actualCents = supplyCharges.reduce((sum, charge) => sum + charge.amountCents, 0);
  const prepPending = !isConverted && status !== "cancelled" && status !== "delivered"
    && (status === "confirmed" || status === "preparing" || status === "ready")
    && (prepView.status === "pending" || prepView.status === "partial");
  const verb = nextActionVerb(status);
  // #165/#168 read model for plan orders: Recibido/Saldo come from the order
  // doc's transactional accumulator, so the card is correct right after a
  // reload. The per-cobro breakdown still only loads when Cobros opens.
  const planView = order.installments ? installmentPlanView(order) : null;
  const hasPaymentRecords = typeof order.paymentsReceivedCents === "number";
  const partnerQuote = !!order.partner && editableQuote(order);
  const owed = planView ? planView.balanceCents > 0 : totals.balance > 0;
  const deliveryHeld = !!planView?.deliveryBlocked && verb === "Entregar";
  // Full-cost profit (FER-03): precio − costo de compra − gastos de venta por
  // pieza. A cancelled order is a full return: its profit is not realized, so
  // no estimate is shown. Cash collected (Total/Pagado/Saldo) stays separate.
  const profitView = status === "cancelled" ? undefined : orderProfitBreakdown(order, state.purchases);
  // #791: a cancelled card shows the SAME gross/devuelto/por-devolver figures
  // as the Cobros sheet — both derive them from cancelledRefundView. The
  // refunds are signed records, so the card fetches this order's records once
  // per revision (scoped read: only cancelled orders that received money).
  const isCancelledCard = status === "cancelled";
  const [refundRecords, setRefundRecords] = useState<{ key: string; state: "fetching" | "ready" | "failed" } | null>(null);
  const refundKey = `${order.id}#${order.paymentsRevision ?? 0}`;
  useEffect(() => {
    if (!isCancelledCard || isConverted) return;
    if (refundRecords?.key === refundKey && refundRecords.state !== "failed") return;
    let active = true;
    setRefundRecords({ key: refundKey, state: "fetching" });
    loadOrderPayments(order.id)
      .then(() => { if (active) setRefundRecords({ key: refundKey, state: "ready" }); })
      .catch(() => { if (active) setRefundRecords({ key: refundKey, state: "failed" }); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCancelledCard, isConverted, refundKey]);
  const refundView = isCancelledCard ? cancelledRefundView(order, payments) : null;
  const refundBreakdownUnavailable = isCancelledCard
    && (refundRecords?.key !== refundKey || refundRecords.state !== "ready");
  const refundBreakdownPlaceholder = refundRecords?.state === "failed" ? "No disponible" : "Cargando…";
  // #309: the shared canonical derivation — negative stock on the exact
  // dimension each line moves (variant stock for variant lines), so the card
  // badge, the editor and the category review can never disagree.
  const shortages = [...shortageByDimension(items, state.products).values()];
  // #399: each previewed line carries its captured color so homonymous fichas
  // are tellable apart in the list; lines without color render as before.
  const preview = items.slice(0, 3).map((item) => `${item.quantity} × ${orderLineLabel(item)}`).join(", ");
  // "T00:00:00" is load-bearing: a bare yyyy-mm-dd parses as UTC and shows the
  // previous day in Mexico (UTC-6).
  const orderDate = order.promisedDate
    ? `Prometido: ${new Date(`${order.promisedDate}T00:00:00`).toLocaleDateString("es-MX")}`
    : order.createdAt ? `Creado: ${new Date(order.createdAt).toLocaleDateString("es-MX")}` : "Sin fecha";

  /** #308 (+ revisión adversarial): name the PDF the browser suggests —
   * Pedido-<REF>-<Clienta> — via document.title while the print dialog is
   * open. Re-entry (iOS double-tap: print is non-blocking there and
   * afterprint never fires) must not re-capture the receipt name as
   * "previous" and stick it forever. */
  const printingRef = useRef(false);
  function printReceipt() {
    if (printingRef.current) return;
    printingRef.current = true;
    const previous = document.title;
    document.title = receiptFileName(orderFolioLabel(order), order.customerName || customer?.name);
    let timer = 0;
    const restore = () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", restore);
      document.title = previous;
      printingRef.current = false;
    };
    window.addEventListener("afterprint", restore, { once: true });
    window.print();
    // Fallback where afterprint never fires; long enough that non-blocking
    // dialogs usually read the titled document before we restore.
    timer = window.setTimeout(restore, 1_500);
  }

  async function advance() {
    const advanced = advanceOrder(order);
    if (!advanced) return;
    try {
      await upsertOrder(advanced);
      toast.success(advancedMessage(advanced));
    } catch (error) {
      if (isConfirmedConversionError(error)) {
        setConfirmedConvertedPointId(error instanceof StaleOrderError ? error.current?.convertedToPointId ?? "converted" : "converted");
      }
      toast.error(orderMutationErrorMessage(error));
    }
  }

  /** One-tap payment collection. #455/#458 r4 (UX review): a REAL payment
   * record with its date and method captured at the moment — never a deposit
   * bump that later forces re-registering the same money twice. The amount is
   * the NET pending (saldo a favor from a sister order is the clienta's money
   * already received there, #189 — not cash here). A legacy order that still
   * carries an unmaterialized deposit keeps its existing Cobros flow. */
  async function collect() {
    // orderTotals().balance is PESOS (decimal); payments take amountText.
    const pendingPesos = orderTotals(order).balance;
    if (pendingPesos > 0) {
      try {
        await registerOrderPayment(order, {
          kind: "payment",
          id: `collect-${order.id}-${pendingPesos}`,
          method: "cash",
          // #458 r4: the REAL CDMX calendar day — the UTC slice rolls at
          // 18:00 local and a late-night collection lands on the next day,
          // leaking a November payment into December's sealed close.
          date: cdmxToday(),
          amountText: pendingPesos.toFixed(2),
          note: "Cobro completo de un toque",
        });
        toast.success("Pedido cobrado");
      } catch (error) {
        // A pending legacy deposit demands its date/method — the Cobros sheet
        // carries that guided flow; never invent it here.
        if (error instanceof Error && error.message.includes("anticipo")) {
          toast.info("Este pedido tiene un anticipo previo sin fecha. Regístralo en Cobros.");
          setPaymentsOpen(true);
          return;
        }
        const convertedConflict = isConfirmedConversionError(error);
        if (convertedConflict) {
          setConfirmedConvertedPointId(error instanceof StaleOrderError ? error.current?.convertedToPointId ?? "converted" : "converted");
        }
        toast.error(convertedConflict ? CONVERTED_ORDER_MESSAGE : "No se pudo registrar el cobro.");
      }
      return;
    }
    const saved = await upsertOrder({ ...order, updatedAt: new Date().toISOString() }).catch(() => null);
    if (!saved) {
      toast.error("No se pudo actualizar el pedido.");
      return;
    }
    if (orderTotals(saved).balance > 0) {
      toast.info("Este pedido ya tiene cobros registrados. Regístralos en Cobros.");
      setPaymentsOpen(true);
      return;
    }
    toast.success("Pedido cobrado");
  }

  const ticket = ticketOpen ? orderTicketText(order, activeStore?.name ?? "Tienda", customer?.name) : "";
  async function copyTicket() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(ticket);
      setCopyFailed(false);
      toast.success("Detalle copiado");
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <>
    <Card className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold text-ink truncate">#{orderFolioLabel(order)} · {order.customerName || customer?.name || "Sin cliente"}</h3>
          <p className="text-xs text-ink-soft truncate">{preview || "Sin productos"}{items.length > 3 && " …"}</p>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <Badge tone={ORDER_STATUS_TONE[status]}>{ORDER_STATUS_LABELS[status]}</Badge>
          {/* #791 B2 (devolución Testing 13-dic): a cancelled card describes
             its refund state FIRST — plan/debt vocabulary never wins on a
             cancelled order, whatever its installments or refund records. */}
          {status === "cancelled" && !isConverted ? (
            refundBreakdownUnavailable ? (
              <Badge tone="neutral">{refundBreakdownPlaceholder}</Badge>
            ) : (refundView?.pendingRefundCents ?? 0) > 0 ? (
              <Badge tone="warning">Devolución parcial</Badge>
            ) : (refundView?.refundedCents ?? 0) > 0 ? (
              <Badge tone="neutral">Devuelto</Badge>
            ) : (refundView?.grossReceivedCents ?? 0) > 0 ? (
              /* Money came in and is fully earmarked (committed refunds /
                 consumed credit) but nothing is handed back YET — in progress,
                 never debt vocabulary. */
              <Badge tone="neutral">Devolución en curso</Badge>
            ) : (
              <Badge tone="neutral">Sin cobros por devolver</Badge>
            )
          ) : planView ? (
            <>
              <Badge tone="info">Pagos por partes</Badge>
              {planView.reserved && <Badge tone="success">Apartado</Badge>}
            </>
          ) : !isConverted ? (
            <Badge tone={PAYMENT_STATUS_TONE[paymentStatus]}>{PAYMENT_STATUS_LABELS[paymentStatus]}</Badge>
          ) : null}
          {/* #563: «Sin anticipo» beside «Mercancía en …» reads as pending
              collection — its cobro lives in the corte del punto. */}
        </div>
      </div>

      <div className="flex flex-wrap gap-2 mt-3 text-xs text-ink-soft">
        {order.partner && <Badge tone="neutral">Partner · {partnerPercentLabel(order.partner.percentMicros)}</Badge>}
        <span>{items.length} {items.length === 1 ? "producto" : "productos"}</span>
        <span>·</span>
        <span>{totals.pieces} {totals.pieces === 1 ? "pieza" : "piezas"}</span>
        <span>·</span>
        <span>{orderDate}</span>
      </div>

      {order.partner && (
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm md:grid-cols-3">
          <StatRow label="Bruto"><Money exact amount={totals.estimatedTotal} /></StatRow>
          <StatRow label="Comisión retenida"><Money exact amount={-order.partner.commissionCents / 100} /></StatRow>
          <StatRow label={status === "cancelled" ? "Neto histórico" : "Neto a cobrar"}><Money exact amount={orderDebtCents(order) / 100} /></StatRow>
        </div>
      )}
      <div className={`grid ${order.partner ? (status === "cancelled" ? "grid-cols-3" : "grid-cols-2") : (status === "cancelled" ? "grid-cols-2 md:grid-cols-4" : "grid-cols-3")} gap-3 mt-3 text-sm`}>
        {!order.partner && <div>
          <StatRow label="Total"><Money exact amount={totals.estimatedTotal} /></StatRow>
          {/* #455 r3 (UX): a confirmed posventa adjustment reconciles the card
              with the close — without it, three surfaces showed two totals. */}
          {(() => {
            // #455 r4 (MAYOR-2): the Total above is the GROSS historical
            // snapshot — it does NOT include the adjustment. The note must
            // read as a derivation, never as an inclusion: "Menos $X de
            // posventa confirmada · total efectivo $Y".
            // #455 r4 (MAYOR-3): same basis as the close — ONLY confirmed
            // incidents count (an agreed-but-unconfirmed replacement must
            // not change the card's number nor wear the "confirmada" label).
            const confirmedIncidents = (order.incidents ?? []).filter((incident) => (incident.events ?? []).some((event) => event.kind === "confirmed"));
            const adjustment = confirmedIncidents.reduce((sum, incident) => sum + incidentsSaleAdjustmentCents([incident]), 0);
            if (confirmedIncidents.length === 0 || !adjustment) return null;
            const effective = Math.max(0, totals.estimatedTotal * 100 + adjustment) / 100;
            return (
              <p className="text-xs text-on-surface-soft">
                {adjustment < 0 ? "Menos" : "Más"} ${(Math.abs(adjustment) / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} de posventa confirmada · total efectivo{" "}
                <Money exact amount={effective} />
              </p>
            );
          })()}
        </div>}
        {status === "cancelled" ? (
          <>
          {/* #791: same label, same figure as the Cobros sheet — the GROSS
              received (refunds never erase money), then what was handed back
              and what is still owed back, each with its own label. */}
          <StatRow label="Total recibido">
            {refundBreakdownUnavailable ? refundBreakdownPlaceholder : <Money exact amount={(refundView?.grossReceivedCents ?? 0) / 100} />}
          </StatRow>
          <StatRow label="Devuelto">
            {refundBreakdownUnavailable ? refundBreakdownPlaceholder : <Money exact amount={(refundView?.refundedCents ?? 0) / 100} />}
          </StatRow>
          <StatRow label="Por devolver" tone={!refundBreakdownUnavailable && (refundView?.pendingRefundCents ?? 0) > 0 ? "danger" : "default"}>
            {refundBreakdownUnavailable ? refundBreakdownPlaceholder : <Money exact amount={(refundView?.pendingRefundCents ?? 0) / 100} />}

          </StatRow>
          </>
        ) : planView ? (
          <>
            <StatRow label="Recibido"><Money exact amount={planView.receivedCents / 100} /></StatRow>
            <StatRow
              label={isConverted ? "Saldo histórico" : planView.balanceCents > 0 ? "Saldo" : totals.availableCredit > 0 ? "A favor" : "Saldo"}
              tone={planView.balanceCents > 0 && !isConverted ? "danger" : totals.availableCredit > 0 ? "success" : "default"}
            >
              {/* #189: a creditor's real "A favor" is the UNCONSUMED surplus.
               * #357: fully consumed reads "Saldo $0.00", matching Cobros. */}
              <Money exact amount={planView.balanceCents > 0 ? planView.balanceCents / 100 : totals.availableCredit} />
            </StatRow>
          </>
        ) : (
          <>
            <StatRow label={hasPaymentRecords ? "Recibido" : "Pagado"}><Money exact amount={totals.paid} /></StatRow>
            <StatRow
              label={isConverted ? "Saldo histórico" : totals.availableCredit > 0 ? "A favor" : "Saldo"}
              /* #563: a converted order owes nothing to collect here — its
                 cobro lives in the point's cut; red would read as pending. */
              tone={totals.balance > 0 && !isConverted ? "danger" : totals.availableCredit > 0 ? "success" : "default"}
            >
              <Money exact amount={totals.availableCredit > 0 ? totals.availableCredit : totals.balance} />
            </StatRow>
          </>
        )}
      </div>
      {totals.appliedCredit > 0 && (
        <p className="text-xs text-ink-soft mt-1">
          Ya se aplicó un saldo a favor de <Money exact amount={totals.appliedCredit} />
          {creditOrigins.length > 0
            ? ` originado en ${creditOrigins.length === 1 ? "el pedido" : "los pedidos"} ${creditOrigins.join(", ")}.`
            : " de otro pedido de la clienta."}
        </p>
      )}
      {chargesComplete && profitView && profitView.profitCents != null && (
        <p className="text-xs text-ink-soft mt-2">
          Ganancia estimada: <Money exact className={profitView.profitCents < 0 ? "text-danger" : ""} amount={profitView.profitCents / 100} />
          {" "}· costo de compra <Money exact amount={profitView.acquisitionCents / 100} />
          {order.partner && profitView.revenueCents > 0 && <>
            {" "}· utilidad bruta <Money exact amount={(profitView.revenueCents - profitView.acquisitionCents) / 100} />
            {" "}· margen sobre bruto {(100 * profitView.profitCents / profitView.revenueCents).toLocaleString("es-MX", { maximumFractionDigits: 2 })}%
          </>}
          {profitView.saleExpenseCents > 0 && <> · gastos de venta <Money exact amount={profitView.saleExpenseCents / 100} /></>}
          {profitView.linesWithoutCost > 0 && ` · ${profitView.linesWithoutCost} ${profitView.linesWithoutCost === 1 ? "línea sin costo" : "líneas sin costo"}`}
          {prepPending && " · No incluye empaques pendientes"}
        </p>
      )}
      {profitView && profitView.profitCents == null && (
        <p className="text-xs text-ink-soft mt-2">
          Ganancia estimada: sin costo registrado.{prepPending && " No incluye empaques pendientes."}
        </p>
      )}
      {/* #427 — the preparation lives with the order: pending materials with
          planning estimate, so consuming them is one visible step Fer cannot
          forget. Estimates are plan-only; the real charge is the consumption. */}
      {!isConverted && status !== "cancelled" && status !== "delivered" && prepView.lines.length > 0 && (
        <div className="mt-2 space-y-1 rounded-lg border border-edge bg-surface px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-ink">Preparación</p>
            {prepView.status === "registered" ? (
              <span className="text-xs font-semibold text-success">Registrada ✓</span>
            ) : prepView.status === "partial" ? (
              <span className="text-xs font-semibold text-warning">Parcial</span>
            ) : (
              <span className="text-xs font-semibold text-on-surface-soft">Pendiente</span>
            )}
          </div>
          {pendingMaterials.slice(0, 3).map((line) => (
            <p key={line.materialId} className="text-xs text-ink-soft">
              {line.pendingUnits} × {line.name}
              {line.rotatedLot
                ? " · costo por verificar (lote cambiado con consumos previos)"
                : line.unitEstimateCents !== null && ` · aprox. ${formatMoneyExact(line.unitEstimateCents / 100)} c/u`}
            </p>
          ))}
          {pendingMaterials.length > 3 && <p className="text-xs">Y {pendingMaterials.length - 3} más en el estimado</p>}
          {prepPending && prepView.estimatedPendingTotalKnown && profitView?.profitCents != null &&
            !profitView.linesWithoutCost && chargesComplete && (
            <p className="text-sm font-semibold">Ganancia estimada con empaques: {formatMoneyExact((profitView.profitCents - prepView.estimatedPendingTotalCents) / 100)}</p>
          )}
          {prepView.status !== "registered" && (
            <p className="text-xs text-on-surface-soft">
              {/* F3: a pending material without a verifiable cost makes the
                  planning estimate INCOMPLETE — it is a known subtotal, never
                  a total («unknown is never zero»). */}
              {prepView.estimatedPendingTotalKnown
                ? <>Materiales estimados: <Money exact amount={prepView.estimatedPendingTotal} /></>
                : "Materiales estimados: No disponible — hay material pendiente sin costo verificable"}
            </p>
          )}
        </div>
      )}
      {(orderHasPackagingRecords || supplyCharges.length > 0) && (
        <p className="mt-2 text-sm tnum">Suministros registrados: {chargesComplete ? formatMoneyExact(actualCents / 100) : "costo por verificar"}</p>
      )}
      {shortages.length > 0 && <Badge tone="warning">Faltan {shortages.reduce((sum, shortage) => sum + shortage.missing, 0)} piezas</Badge>}
      {/* #886: a delivery discrepancy confirmed at cancellation is a visible
          exception on the order — it never resolves silently. */}
      {orderHasDeliveryDiscrepancy(order) && <Badge tone="warning">Entrega por reconciliar</Badge>}
      {/* #886 inc.2: a closed discrepancy shows its authorized correction —
          the reconciliation trail carries the evidence (note, author,
          adjustment); the original confirmation was never rewritten. */}
      {!orderHasDeliveryDiscrepancy(order) && (order.deliveryReconciliations?.length ?? 0) > 0 && (
        <Badge tone="info">Entrega reconciliada</Badge>
      )}
      {/* #524: converted order — the merchandise (and its money) lives at a
          point of sale now; history stays readable, commercial actions close. */}
      {isConverted && (
        <Badge tone="info">Mercancía en {pointName(displayOrder.convertedToPointId ?? "") ?? "punto de venta"}</Badge>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {showEditAction && !order.convertedToPointId && (
          <Button variant="ghost" onClick={onEdit}>Editar pedido</Button>
        )}
        <Button variant="ghost" onClick={() => { setCopyFailed(false); setTicketOpen(true); }}>Ver detalle para compartir</Button>
        {!partnerQuote && <Button variant="ghost" onClick={() => setPaymentsOpen(true)}>Cobros</Button>}
        {/* #563: on a converted order «Empaques» and «Incidencia» exist only
            to CONSULT records already there — the write flows live in the
            point's cut, and a button with nothing behind it would promise an
            action the transaction rejects.
            N6 (devolución 13-dic): existing records keep the button visible
            on EVERY status (cancelled/delivered/asked/quoted included) so
            the consult sheet stays reachable; the sheet itself is read-only
            outside confirmed|preparing|ready|delivered (#915 inc.1: a
            delivered order re-opens capture for the forgotten packaging;
            the transaction guards the delivery month). */}
        {(orderHasPackagingRecords || supplyCharges.length > 0 || prepPending || status === "delivered") && (
          <Button variant={prepPending ? "secondary" : "ghost"} onClick={() => setPackagingOpen(true)}>
            {prepPending ? (prepView.status === "partial" ? "Continuar preparación" : "Registrar empaques") : "Empaques"}
          </Button>
        )}
        {(order.deliveries ?? []).length > 0 && status !== "cancelled" && (
          <Button variant="ghost" onClick={() => setDeliveryOpen(true)}>Entregas</Button>
        )}
        {/* #563: on a converted order, Incidencia is available only to consult
            existing records. New incident handling belongs to Puntos de venta. */}
        {((isConverted && (order.incidents?.length ?? 0) > 0)
          || (!isConverted && (status !== "cancelled" || (order.incidents?.length ?? 0) > 0))) && (
          <Button variant="ghost" disabled={!!order.partner} title={order.partner ? "Antes de devolver o cambiar piezas de partner se debe autorizar el ajuste de comisión." : undefined} onClick={() => setIncidentOpen(true)}>Incidencia{(order.incidents?.length ?? 0) > 0 ? ` (${order.incidents!.length})` : ""}</Button>
        )}
      </div>
      {/* #369: a cancelled order admits no new cobros — hide the charge row;
          the Cobros sheet stays reachable as read-only evidence. */}
      {status !== "cancelled" && !isConverted && (verb || owed) && (
        <div className="mt-3 flex flex-col gap-2">
          <div className="flex gap-2">
            {verb && (
              <Button
                full
                disabled={deliveryHeld}
                onClick={() => {
                  // #333: delivering registers WHAT was handed (per piece, with
                  // its effective date) instead of a bare status flip. Orders
                  // without product lines keep the plain advance.
                  if (verb === "Preparar") setPrepareOpen(true);
                  else if (verb === "Entregar" && pendingDeliveries(order).length > 0) setDeliveryOpen(true);
                  else void advance();
                }}
              >
                {verb}
              </Button>
            )}
            {planView ? (
              !partnerQuote && owed && (
                <Button variant="secondary" full onClick={() => setPaymentsOpen(true)}>Abonar</Button>
              )
            ) : (
              !partnerQuote && totals.balance > 0 && (
                <Button variant="secondary" full onClick={order.partner || hasPaymentRecords ? () => setPaymentsOpen(true) : collect}>Cobrar</Button>
              )
            )}
          </div>
          {deliveryHeld && (
            <p className="text-xs text-on-surface-soft">La entrega se habilita al liquidar el total.</p>
          )}
        </div>
      )}
      {/* #333: delivery progress and the missing-evidence note show on ANY
          status — a delivered-and-paid card had no action row to host them. */}
      {deliveryProgressLabel(order) && (
        <p className="text-xs text-ink-soft">{deliveryProgressLabel(order)}</p>
      )}
      {status === "delivered" && !effectiveDeliveryDate(order) && (order.deliveries ?? []).length === 0 && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-on-surface-soft">Fecha de entrega por confirmar.</p>
          {!order.convertedToPointId && items.some((item) => item.productId) && (
            <Button size="sm" variant="secondary" onClick={() => setDeliveryOpen(true)}>
              Completar evidencia de entrega
            </Button>
          )}
        </div>
      )}
    </Card>
    <Sheet open={ticketOpen} onClose={() => setTicketOpen(false)} title="Detalle para compartir">
      {/* #307: wide screens put the copyable text (left) beside the receipt
          (right); narrow screens stack them in task order (texto → copiar →
          recibo → imprimir) without horizontal scroll.
          #405: both panels fill equal columns and surfaces (textarea and
          receipt stretch), so the two equivalent actions — Copiar detalle /
          Imprimir / Guardar PDF — share axis, height and variant regardless
          of which side carries more content. The print button's label states
          the action; no fixed help paragraph below it. */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <TextArea fill label="Detalle del pedido" value={ticket} readOnly rows={Math.min(16, Math.max(6, ticket.split("\n").length))} />
          {copyFailed && <p className="text-danger">No se pudo copiar. Selecciona el texto y cópialo manualmente.</p>}
          <Button full className="mt-auto" onClick={copyTicket}>Copiar detalle</Button>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          {/* Printable receipt (#139): same canonical money as the text above.
              #405: the receipt carries the same field label as the text panel
              so both bordered surfaces start (and, stretched, end) at the same
              heights in the two-column layout. */}
          <div className="flex min-h-0 flex-1 flex-col">
            <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-on-surface-soft">Recibo</span>
            <OrderReceipt data={orderTicketData(order, activeStore?.name ?? "Tienda", customer?.name)} />
          </div>
          {/* #530: optional print clarification travels in the design-system
              help tip BESIDE the action — never a fixed paragraph under it
              (#405). The button keeps its label and behavior; the tip only
              narrows it by its own 40px trigger, at the same height. */}
          <div className="mt-auto flex items-center gap-2">
            <Button className="min-w-0 flex-1" onClick={printReceipt}>Imprimir / Guardar PDF</Button>
            <HelpTip label="Ayuda: imprimir y guardar PDF">
              En el diálogo de impresión, elige «Guardar como PDF» como destino para guardar el recibo como archivo.
            </HelpTip>
          </div>
        </div>
      </div>
    </Sheet>
    <OrderPaymentsSheet
      order={displayOrder}
      open={paymentsOpen}
      onClose={() => setPaymentsOpen(false)}
      onConverted={(pointId) => setConfirmedConvertedPointId(pointId)}
    />
    <IncidentSheet
      order={displayOrder}
      open={incidentOpen}
      onClose={() => setIncidentOpen(false)}
      onEditOrder={displayOrder.convertedToPointId ? undefined : onEdit}
    />
    <DeliverySheet order={displayOrder} open={deliveryOpen} onClose={() => setDeliveryOpen(false)} />
    <PrepareOrderDialog
      order={prepareOpen ? order : null}
      onPrepared={prepPending ? () => setPackagingOpen(true) : undefined}
      onClose={() => setPrepareOpen(false)}
      onConverted={(pointId) => setConfirmedConvertedPointId(pointId)}
    />
    {packagingOpen && <PackagingSheet order={displayOrder} onClose={() => setPackagingOpen(false)} />}
    </>
  );
}
