// #253 — order-prep packaging suggestion: one tap consumes the linked
// supplies for this order (per-line level materials + once-per-order set).
// Execution reuses consumeSupplyTx via the store; each line's availability is
// re-validated by the transaction itself, so a stale view can never
// over-consume — it surfaces as a per-line problem instead.
// #427 — preparation is ONE confirmation (no redundant second dialog); each
// consumption carries materialId plus a deterministic order+material+attempt
// id, so retrying after a partial or ambiguous failure dedupes in the
// transaction instead of charging twice.
import { useMemo, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import { Button, Sheet, TextField, useToast } from "../../design-system";
import { supplyAvailableQuantity, supplyAverageUnitCostCents } from "../../lib/expenses";
import { formatMoneyExact } from "../../lib/money";
import { orderReference } from "../../lib/orders";
import {
  packagingPrepView,
  prepConsumptionId,
  suggestOrderPackaging,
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

  const expenseFor = (line: PackagingSuggestionLine) =>
    line.supplyExpenseId
      ? state.expenses.find((e) => e.id === line.supplyExpenseId && e.storeId === order.storeId)
      : undefined;

  async function run() {
    setBusy(true);
    const newConsumed: Record<string, boolean> = { ...consumed };
    const newProblems: Record<string, string> = {};
    let okCount = 0;
    for (const line of suggestion.lines) {
      // H1: a line already consumed (this run or a previous one) is never
      // re-charged — retrying after a partial failure only retries the rest.
      if (consumed[line.materialId]) continue;
      const units = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
      if (units <= 0) continue;
      // QA14 (F3): an ambiguous retry after a state refresh must never
      // re-charge what the transaction already committed for this order —
      // prepView is derived from the refreshed expenses, so a line whose
      // committed units already cover the captured amount is skipped.
      if (alreadyConsumed(line) >= units) continue;
      const expense = expenseFor(line);
      if (!expense) {
        newProblems[line.materialId] = "sin suministro vinculado (solo estimado)";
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
  // operator must see the cost of what they actually captured.
  const pendingEstimateTotal = suggestion.lines.reduce((sum, line) => {
    const units = Math.round(Number(unitsByMaterial[line.materialId] ?? "0"));
    const unitEstimateCents = prepView.lines.find((l) => l.materialId === line.materialId)
      ?.unitEstimateCents ?? null;
    return sum + (unitEstimateCents !== null ? (units * unitEstimateCents) / 100 : 0);
  }, 0);

  return (
    <Sheet open onClose={onClose} title={`Empaques del pedido #${orderReference(order.id)} · ${customerName}`}>
      <div className="space-y-4">
        {/* #563: a converted order's packaging records are history — the
            sheet consults what was consumed; new consumptions would charge
            sale expenses to a pedido whose sale lives in the point's cut. */}
        {order.convertedToPointId && (
          <p className="text-sm text-on-surface-soft">
            Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.
          </p>
        )}
        {suggestion.lines.length === 0 ? (
          <p className="text-sm text-on-surface-soft">
            No hay materiales sugeridos para los niveles de este pedido. Configura los perfiles en
            Productos → Empaques.
          </p>
        ) : (
          <>
            <p className="text-sm text-on-surface-soft">
              Sugerencia según el nivel de cada línea y el set por pedido del nivel dominante. Ajusta
              unidades antes de confirmar; el cargo real sale de cada suministro vinculado.
            </p>
            <ul className="space-y-2">
              {suggestion.lines.map((line) => {
                const expense = expenseFor(line);
                const already = alreadyConsumed(line);
                const fullyConsumed = already >= line.units && line.units > 0;
                // Snapshot note (review F3): with two materials sharing one
                // supply, availability shown can lag one consumption behind;
                // the transaction re-validates and reports the real remainder.
                const available = expense ? supplyAvailableQuantity(expense) : null;
                const unitCost = expense ? supplyAverageUnitCostCents(expense) : null;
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
                      {!order.convertedToPointId && (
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
                        {expense
                          ? `${available} disponibles × ${formatMoneyExact((unitCost ?? 0) / 100)}`
                          : line.estimatedCost !== undefined
                            ? `estimado ${formatMoneyExact(line.estimatedCost)} c/u (sin suministro)`
                            : "sin suministro vinculado"}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
            {!order.convertedToPointId && (
              <div className="space-y-2">
                <p className="text-sm text-on-surface-soft">
                  Costo real al confirmar ≈ {formatMoneyExact(pendingEstimateTotal)} — puede variar un centavo por el
                  reparto del lote. Se descuenta de los suministros y el pedido carga el costo exacto como gasto de
                  venta: reduce la ganancia del pedido, nunca su total ni el saldo de la clienta.
                </p>
                {/* #427: ONE confirmation — the button itself is the confirm;
                    no redundant second dialog for an ordinary preparation. */}
                <Button full disabled={busy} onClick={() => void run()}>
                  {busy ? "Consumiendo…" : "Confirmar preparación"}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
