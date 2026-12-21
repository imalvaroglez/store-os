// #253 — order-prep packaging suggestion: one tap consumes the linked
// supplies for this order (per-line level materials + once-per-order set).
// Execution reuses consumeSupplyTx via the store; each line's availability is
// re-validated by the transaction itself, so a stale view can never
// over-consume — it surfaces as a per-line problem instead.
// #427 — preparation is ONE confirmation (no redundant second dialog); each
// consumption carries materialId plus a deterministic order+material+attempt
// id, so retrying after a partial or ambiguous failure dedupes in the
// transaction instead of charging twice.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import { Button, Sheet, TextField, useToast } from "../../design-system";
import { supplyAvailableQuantity } from "../../lib/expenses";
import { formatMoneyExact } from "../../lib/money";
import { cdmxDateOf } from "../../lib/monthlyClose";
import { effectiveOrderStatus, orderFolioLabel } from "../../lib/orders";
import {
  packagingPrepView,
  prepConsumptionId,
  suggestOrderPackaging,
  supplyEstimateCents,
  type PackagingSuggestionLine,
} from "../../lib/packaging";
import type { Order } from "../../types";

export function PackagingSheet({ order, onClose }: { order: Order; onClose: () => void }) {
  const { state, activeStore, consumeSupply } = useStore();
  const customerName = order.customerName || state.customers.find((customer) =>
    customer.id === order.customerId && customer.storeId === order.storeId
  )?.name || "Sin cliente";
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [consumed, setConsumed] = useState<Record<string, boolean>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});

  const customerTier = state.customers.find((c) => c.id === order.customerId && c.storeId === order.storeId)
    ?.assignedPriceTierId;
  // N6 (devolución 13-dic): outside confirmed|preparing|ready (and on a
  // cancelled/converted order) the sheet is CONSULT-ONLY — no capture, no
  // confirm button promising a write the transaction rejects.
  // #915 inc.1: a DELIVERED order re-opens capture for the forgotten
  // packaging — the transaction guards the delivery month (no authorized
  // close) and rejects sealed months with the close-adjustment path.
  const consultOnly =
    effectiveOrderStatus(order) === "cancelled"
    || ![ "confirmed", "preparing", "ready", "delivered" ].includes(effectiveOrderStatus(order));
  const suggestion = useMemo(
    () =>
      suggestOrderPackaging({
        order,
        packaging: activeStore?.packaging,
        fallbackTier: customerTier ?? activeStore?.defaultTierId,
      }),
    [order, activeStore, customerTier]
  );
  // #427 — canonical preparation view: per-material attribution of what this
  // order already consumed (review F4 / adversarial H1), so a reopen or a
  // retry after a partial failure NEVER re-charges what is already on the order.
  const prepView = useMemo(
    () =>
      packagingPrepView({
        order,
        packaging: activeStore?.packaging,
        expenses: state.expenses,
        fallbackTier: customerTier ?? activeStore?.defaultTierId,
      }),
    [order, activeStore, customerTier, state.expenses]
  );
  const alreadyConsumed = (line: PackagingSuggestionLine) =>
    prepView.lines.find((l) => l.materialId === line.materialId)?.alreadyUnits ?? 0;
  const [unitsByMaterial, setUnitsByMaterial] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      suggestion.lines.map((line) => [line.materialId, String(Math.max(0, line.units - alreadyConsumed(line)))])
    )
  );
  // Devolución r3 (F3): a state refresh that reveals newly committed units
  // shrinks the captured amount by the same delta — an ambiguous retry sends
  // only what is still missing, while a PARTIAL continuation (units already
  // consumed < suggestion) keeps its captured remainder intact.
  const committedRef = useRef<Record<string, number>>(Object.fromEntries(prepView.lines.map((l) => [l.materialId, l.alreadyUnits])));
  useEffect(() => {
    setUnitsByMaterial((current) => {
      let next: Record<string, string> | null = null;
      for (const line of prepView.lines) {
        const delta = line.alreadyUnits - (committedRef.current[line.materialId] ?? 0);
        if (delta <= 0) continue;
        const captured = Math.round(Number(current[line.materialId] ?? "0") || 0);
        next = { ...(next ?? current), [line.materialId]: String(Math.max(0, captured - delta)) };
      }
      return next ?? current;
    });
    committedRef.current = Object.fromEntries(prepView.lines.map((l) => [l.materialId, l.alreadyUnits]));
  }, [prepView]);

  const expenseFor = (line: PackagingSuggestionLine) =>
    line.supplyExpenseId
      ? state.expenses.find((e) => e.id === line.supplyExpenseId && e.storeId === order.storeId)
      : undefined;

  async function run() {
    setBusy(true);
    const newConsumed: Record<string, boolean> = { ...consumed };
    const newProblems: Record<string, string> = {};
    let okCount = 0;
    // B4 (devolución 13-dic): only a sale-committed order admits physical
    // consumption — asked/quoted are commercial states whose sale is not
    // committed yet. #915 inc.1: a DELIVERED order also admits the forgotten
    // packaging; the transaction guards the delivery month (sealed close /
    // unverifiable date reject there, fail-closed). The status is re-read
    // here (fresh prop) and the transaction re-checks cancelled races
    // server-side.
    const status = effectiveOrderStatus(order);
    if (status !== "confirmed" && status !== "preparing" && status !== "ready" && status !== "delivered") {
      setBusy(false);
      toast.error("Confirma el pedido antes de registrar empaques.");
      return;
    }
    for (const line of suggestion.lines) {
      // H1: a line already consumed (this run or a previous one) is never
      // re-charged — retrying after a partial failure only retries the rest.
      if (consumed[line.materialId]) continue;
      // B3: a rotated lot is never chargeable from this sheet — the cost of
      // the already-consumed units is not reconcilable here.
      const prepLine = prepView.lines.find((l) => l.materialId === line.materialId);
      // N7 (devolución 13-dic): a rotated lot only blocks ITS line — empty
      // lines pass through so the remaining materials can still confirm.
      if (prepLine?.rotatedLot) {
        const rotatedUnits = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
        if (rotatedUnits > 0) newProblems[line.materialId] = "lote cambiado con consumos previos — revisa la conciliación";
        continue;
      }
      const units = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
      if (units <= 0) continue;
      // QA14 (F3) + devolución r3: a line whose committed units already cover
      // the WHOLE suggestion is fully consumed — nothing left to charge. The
      // ambiguous-retry dedup lives in the captured-amount sync above, so a
      // partial continuation (already < suggestion) still consumes its
      // captured remainder instead of being blocked.
      if (line.units > 0 && alreadyConsumed(line) >= line.units) continue;
      const expense = expenseFor(line);
      if (!expense) {
        // N3/N6: a BROKEN link (configured but missing/foreign) is unknown —
        // a planning-only material with captured units is a promise the flow
        // rejects, so both surface as problems instead of silently passing.
        newProblems[line.materialId] = line.supplyExpenseId
          ? "suministro no disponible — costo por verificar"
          : "sin suministro vinculado: este material es solo planeación y no genera cargo";
        continue;
      }
      // N1 (devolución 13-dic): a captured line whose lot cost cannot be
      // verified never reaches the transaction — «nothing incomplete enables
      // an authorization». The transaction re-checks the same guard.
      if (supplyEstimateCents(expense) == null) {
        newProblems[line.materialId] = "costo del lote por verificar — revisa el gasto antes de consumir";
        continue;
      }
      const available = supplyAvailableQuantity(expense);
      if (units > available) {
        newProblems[line.materialId] = `solo hay ${available} disponibles`;
        continue;
      }
      try {
        // The transaction re-validates against the fresh doc: a stale view
        // throws "Solo quedan N disponibles" instead of over-consuming.
        // #427: stable id + materialId — an ambiguous retry dedupes by id
        // inside consumeSupplyTx instead of charging twice.
        const attempt = (expense.supply?.consumptions ?? []).filter(
          (c) => c.orderId === order.id && c.materialId === line.materialId
        ).length;
        await consumeSupply(expense, {
          id: prepConsumptionId(order.id, line.materialId, attempt),
          quantity: units,
          orderId: order.id,
          materialId: line.materialId,
        });
        newConsumed[line.materialId] = true;
        okCount += 1;
      } catch (error) {
        newProblems[line.materialId] = error instanceof Error && error.message ? error.message : "no se pudo consumir";
      }
    }
    setConsumed(newConsumed);
    setProblems(newProblems);
    setBusy(false);
    if (Object.keys(newProblems).length === 0) {
      toast.success(okCount > 0 ? `Consumo registrado: ${okCount} material(es) cargados al pedido.` : "Nada que consumir.");
      onClose();
    } else {
      toast.error("Algunos materiales no se pudieron consumir — revisa la lista.");
    }
  }

  // QA14: the estimate follows the EDITABLE units, not the suggestion — the
  // operator must see the cost of what they actually captured. Devolución r3
  // (F3): a captured line without a verifiable unit cost makes the whole
  // estimate unknown — never «≈ $0.00».
  // Mayor (devolución 13-dic): accumulate in INTEGER CENTS — no pesos float
  // round-trip; divide once at display time.
  const pendingEstimate = suggestion.lines.reduce(
    (acc, line) => {
      const units = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
      if (units <= 0) return acc;
      const prepLine = prepView.lines.find((l) => l.materialId === line.materialId);
      // B3: a rotated lot makes the pending cost unverifiable from this
      // sheet — the new lot's unit cost does not describe the order's real
      // packaging cost.
      if (prepLine?.rotatedLot) return { cents: acc.cents, known: false };
      // B2: a PLANNING-ONLY material (no supply link by design) never charges
      // — it does not make the real-cost estimate unknown. A material whose
      // link is broken or whose lot cost cannot be verified does.
      if (prepLine?.planningOnly) return { cents: acc.cents, known: acc.known };
      const unitEstimateCents = prepLine?.unitEstimateCents ?? null;
      if (unitEstimateCents === null) return { cents: acc.cents, known: false };
      return { cents: acc.cents + units * unitEstimateCents, known: acc.known };
    },
    { cents: 0, known: true }
  );
  const pendingEstimatePesos = pendingEstimate.cents / 100;

  // Devolución Testing r4 (F3/UX): a captured material without a linked
  // supply is planning-only — the panel must say it never charges, instead
  // of promising a supply charge the flow does not execute.
  // B5: consumption EVENTS attributed to this order whose matching order
  // charge is missing — surfaced for reconciliation, never passed silently.
  // N5 (devolución 13-dic): a charge amount must be a safe non-negative
  // integer before it may be presented as money — an unreadable figure is
  // «por verificar», never −$1.00 or $NaN.
  const supplyChargeText = (charge: { amountCents?: unknown; description?: unknown; at?: unknown }) => {
    const amount = charge.amountCents;
    const readable = typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;
    return `${String(charge.description ?? "Cargo de suministro")} · ${cdmxSafeDate(charge.at)} · ${
      readable ? formatMoneyExact((amount as number) / 100) : "costo por verificar"
    }`;
  };
  const cdmxSafeDate = (iso: unknown) => {
    if (typeof iso !== "string" || !iso) return "fecha por verificar";
    try {
      return cdmxDateOf(iso);
    } catch {
      return "fecha por verificar";
    }
  };
  const chargeEvents = (order.saleExpenses ?? []).filter((charge) => charge.supplyConsumptionId).length;
  const consumptionEvents = state.expenses
    .filter((e) => e.storeId === order.storeId && e.supply)
    .reduce((sum, e) => sum + (e.supply?.consumptions ?? []).filter((c) => c.orderId === order.id).length, 0);
  const orphanConsumptions = Math.max(0, consumptionEvents - chargeEvents);
  const unlinkedCaptured = suggestion.lines.some((line) => {
    const units = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
    if (units <= 0) return false;
    if (line.units > 0 && alreadyConsumed(line) >= line.units) return false;
    return !expenseFor(line);
  });
  // UX/B5: a registered preparation whose consumptions are not fully matched
  // by well-formed, non-negative charges is NOT «complete» — the consult view
  // must surface the exception instead of showing an empty, silent sheet.
  const consumptionCount = state.expenses
    .filter((e) => e.storeId === order.storeId && e.supply)
    .reduce((sum, e) => sum + (e.supply?.consumptions ?? []).filter((c) => c.orderId === order.id).length, 0);
  function chargesCompleteForConsult(): boolean {
    const charges = (order.saleExpenses ?? []).filter((charge) => charge.supplyConsumptionId);
    if (charges.length !== consumptionCount) return false;
    return charges.every((charge) =>
      Number.isSafeInteger(charge.amountCents) && charge.amountCents >= 0 &&
      typeof charge.expenseId === "string" && !!charge.expenseId &&
      state.expenses.some((e) =>
        e.storeId === order.storeId &&
        (e.supply?.consumptions ?? []).some((c) => c.id === charge.supplyConsumptionId)
      )
    );
  }

  return (
    <Sheet open onClose={onClose} title={`Empaques del pedido #${orderFolioLabel(order)} · ${customerName}`}>
      <div className="space-y-4">
        {/* #563: a converted order's packaging records are history — the
            sheet consults what was consumed; new consumptions would charge
            sale expenses to a pedido whose sale lives in the point's cut. */}
        {order.convertedToPointId && (
          <p className="text-sm text-on-surface-soft">
            Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.
          </p>
        )}
        {(order.saleExpenses ?? []).filter((charge) => charge.supplyConsumptionId).map((charge) => (
          <p key={charge.id} className="text-sm tnum">{supplyChargeText(charge)}</p>
        ))}
        {/* N5 (devolución 13-dic): a DELIVERED order with orphan consumptions
            still lists them for reconciliation — the consult view is never an
            empty silent sheet. The same warning applies to PARTIAL states. */}
        {orphanConsumptions > 0 && effectiveOrderStatus(order) !== "cancelled" && (
          <p className="text-xs text-warning">
            {orphanConsumptions} {orphanConsumptions === 1 ? "consumo sin cargo correspondiente" : "consumos sin cargo correspondiente"} —
            revisa la conciliación antes de cerrar el periodo; el costo queda por verificar.
          </p>
        )}
        {/* #915 inc.1: a delivered order keeps its capture open for the
            forgotten packaging; the N5 warnings stay visible and the
            transaction guards the delivery month (sealed → ajuste de cierre). */}
        {effectiveOrderStatus(order) === "delivered" && (
          <div className="space-y-2">
            <p className="text-sm">Pedido entregado: registra aquí los empaques que faltaron al preparar; el cargo baja la ganancia del pedido.</p>
            {/* N5: consumption evidence without its matching charge — or with
                an unreadable charge — stays visible on the delivered sheet;
                never an empty, silent (or corrupt) view. */}
            {(orphanConsumptions > 0 || (consumptionCount > 0 && !chargesCompleteForConsult())) && (
              <p className="text-xs text-warning">
                Hay consumos cuyo cargo no se puede verificar. Revisa la conciliación antes de cerrar el periodo; el costo queda por verificar.
              </p>
            )}
          </div>
        )}
        {effectiveOrderStatus(order) === "cancelled" ? (
          <div className="space-y-2">
            <p className="text-sm">Pedido cancelado. La hoja es de consulta: no se registran consumos nuevos.</p>
            {/* B5: orphan consumptions (registered without their matching
                charge) stay visible for reconciliation — never silently. */}
            {orphanConsumptions > 0 && (
              <p className="text-xs text-warning">
                {orphanConsumptions} {orphanConsumptions === 1 ? "consumo sin cargo correspondiente" : "consumos sin cargo correspondiente"} —
                revisa la conciliación antes de cerrar el periodo; el costo queda por verificar.
              </p>
            )}
          </div>
        ) : suggestion.lines.length === 0 ? (
          <p className="text-sm text-on-surface-soft">
            No hay materiales sugeridos para los niveles de este pedido. Configura los perfiles en
            Productos → Empaques.
          </p>
        ) : (
          <>
            <p className="text-sm text-on-surface-soft">
              {prepView.status === "registered" || order.convertedToPointId
                ? "Consulta de materiales. Los cargos registrados conservan su costo original."
                : effectiveOrderStatus(order) === "delivered"
                  ? "Confirma solo las unidades que usaste de los empaques que faltaron."
                  : "Confirma solo las unidades que usaste. Deja en cero los materiales pendientes."}
            </p>
            {/* UX (devolución 13-dic): a registered-but-unverifiable cost
                stays visible for reconciliation — an empty/invisible consult
                sheet hides the exact exception the operator must act on.
                N5: the exception warning applies to partial states too, not
                only to a fully registered preparation. */}
            {(prepView.status === "registered" || prepView.status === "partial") && !chargesCompleteForConsult() && (
              <p className="text-xs text-warning">
                Hay consumos cuyo cargo no se puede verificar. Revisa la conciliación antes de cerrar el periodo; el costo queda por verificar.
              </p>
            )}
            <ul className="space-y-2">
              {suggestion.lines.map((line) => {
                    const prepLine = prepView.lines.find((l) => l.materialId === line.materialId);
                const expense = expenseFor(line);
                const already = alreadyConsumed(line);
                const fullyConsumed = already >= line.units && line.units > 0;
                // Snapshot note (review F3): with two materials sharing one
                // supply, availability shown can lag one consumption behind;
                // the transaction re-validates and reports the real remainder.
                const available = expense ? supplyAvailableQuantity(expense) : null;
                // B1 (devolución 13-dic): the raw average is NEVER null when the
                // expense exists — an invalid lot fabricated a unit cost. Use
                // the guarded estimate: unreadable lot ⇒ «costo por verificar».
                const unitCost = expense ? supplyEstimateCents(expense) : null;
                return (
                  <li key={line.materialId} className="space-y-1 rounded-lg border border-edge bg-surface px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-ink">{line.name}</p>
                      {fullyConsumed ? (
                        <span className="text-xs font-semibold text-success">Ya consumido en este pedido</span>
                      ) : consumed[line.materialId] ? (
                        <span className="text-xs font-semibold text-success">Consumido</span>
                      ) : problems[line.materialId] ? (
                        <span className="text-xs font-semibold text-danger">{problems[line.materialId]}</span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-end gap-2">
                      {/* N6 (devolución 13-dic): capture exists ONLY while the
                          sale is committed (confirmed/preparing/ready) or, per
                          #915 inc.1, on a delivered order with an open delivery
                          month — on asked/quoted the sheet is read-only consult,
                          never a capture promising a write the tx rejects. */}
                      {!order.convertedToPointId && prepView.status !== "registered" && consultOnly === false && !prepLine?.rotatedLot && (
                        <div className="w-28">
                          <TextField
                            label="Unidades"
                            inputMode="numeric"
                            disabled={busy || consumed[line.materialId] || fullyConsumed}
                            value={unitsByMaterial[line.materialId] ?? "0"}
                            onChange={(e) =>
                              setUnitsByMaterial((current) => ({
                                ...current,
                                [line.materialId]: e.target.value.replace(/[^\d]/g, ""),
                              }))
                            }
                          />
                        </div>
                      )}
                      <p className="pb-2 text-xs text-on-surface-soft">
                        {already > 0 ? `ya consumidos ${already} · ` : ""}
                        {prepLine?.rotatedLot
                          ? "lote cambiado con consumos previos — costo por verificar"
                          : expense
                          ? `${available} disponibles × ${unitCost == null ? "costo por verificar" : formatMoneyExact(unitCost / 100)}`
                          : // N3 (devolución 13-dic): a material WITH a configured link
                            // whose expense is missing/foreign is a BROKEN link — its
                            // charge-relevant cost is unknown, never the plan estimate.
                            line.supplyExpenseId
                            ? "suministro no disponible — costo por verificar"
                            : line.estimatedCost !== undefined
                              ? `estimado ${formatMoneyExact(line.estimatedCost)} c/u (solo planeación, no genera cargo)`
                              : "sin suministro vinculado"}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
            {!order.convertedToPointId && prepView.status !== "registered" && consultOnly === false && (
              <div className="space-y-2">
                <p className="text-sm text-on-surface-soft">
                  {pendingEstimate.known
                    ? <>Costo real al confirmar ≈ {formatMoneyExact(pendingEstimatePesos)} — puede variar un centavo por el
                      reparto del lote.</>
                    : <>Costo real al confirmar: No disponible — al menos un material capturado no tiene costo
                      verificable.</>}{" "}
                  {unlinkedCaptured
                    ? <>Los materiales sin suministro vinculado son solo planeación: no generan cargo al confirmar. </>
                    : null}
                  Se descuenta de los suministros y el pedido carga el costo exacto como gasto de
                  venta: reduce la ganancia del pedido, nunca su total ni el saldo de la clienta.
                </p>
                {/* #427: ONE confirmation — the button itself is the confirm;
                    no redundant second dialog for an ordinary preparation.
                    N1/N7 (devolución 13-dic): a preparation whose captured
                    lines include an unverifiable lot cost or a rotated lot is
                    NOT confirmable — the operator must resolve or clear those
                    lines first (fail-closed, never a $0.00 charge). */}
                <Button
                  full
                  disabled={busy || !pendingEstimate.known}
                  onClick={() => void run()}
                >
                  {busy ? "Consumiendo…" : effectiveOrderStatus(order) === "delivered"
                    ? "Registrar empaques"
                    : pendingEstimate.known ? "Confirmar preparación" : "Confirma solo materiales con costo verificable"}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
