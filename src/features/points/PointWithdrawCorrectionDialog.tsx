// #672 — preview and confirm the correction of one confirmed withdrawal:
// the operator sees the entries and quantities that come back (AC1), the
// warehouse/point before-and-after and the historical-cost valuation, types
// the motive, and the server transaction re-validates everything. Blocked
// corrections show their reason instead of a confirm button.
import { useState } from "react";
import { Button, Dialog, TextArea, TextField } from "../../design-system";
import { formatMoneyExact } from "../../lib/money";
import { uid } from "../../lib/ids";
import { withdrawCorrectionPreview } from "./pointWithdrawCorrection";
import type { PointEntry, PointOperation, Product } from "../../types";
import type { CorrectWithdrawFromPointParams, CorrectWithdrawFromPointResult } from "../../app/firebase/pointFunctions";

const REFUSALS = new Set([
  "functions/aborted", "functions/already-exists", "functions/failed-precondition",
  "functions/invalid-argument", "functions/not-found", "functions/permission-denied",
  "functions/resource-exhausted", "functions/unauthenticated",
]);

function refusalText(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  const bareCode = typeof code === "string" ? code.replace(/^functions\//, "") : null;
  const message = error instanceof Error ? error.message.replace(/\s+\[\d+\]$/, "") : "";
  return message && message !== bareCode ? message : fallback;
}

export function PointWithdrawCorrectionDialog({
  operation,
  entries,
  operations,
  products,
  closedMonths,
  onConfirm,
  onClose,
}: {
  operation: PointOperation;
  entries: PointEntry[];
  operations: PointOperation[];
  products: Product[];
  /** Authorized closes (YYYY-MM) of the point's store. */
  closedMonths: string[];
  onConfirm: (params: CorrectWithdrawFromPointParams) => Promise<CorrectWithdrawFromPointResult>;
  onClose: () => void;
}) {
  const [motive, setMotive] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One intent per dialog session: retrying the SAME load converges on the
  // same correction; a reopened dialog generates a fresh intent.
  const [intentId] = useState(() => uid());
  const preview = withdrawCorrectionPreview({ operation, entries, operations, products, closedMonths });
  const valid = preview.eligible && motive.trim().length > 0 && motive.trim().length <= 500;

  const confirmed = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onConfirm({
        storeId: operation.storeId,
        pointId: operation.pointId,
        intentId,
        operationId: operation.id,
        motive: motive.trim(),
      });
      if (!result.corrected && result.alreadyCorrected) {
        setError("Este retiro ya tenía una corrección registrada; no se hizo ningún cambio.");
        return;
      }
      onClose();
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code;
      if (typeof code === "string" && REFUSALS.has(code)) {
        setError(refusalText(cause, "La corrección no se pudo aplicar."));
      } else {
        setError("No llegó la respuesta del servidor. Si la corrección ya se aplicó, reintentar no la duplica.");
      }
    } finally {
      setBusy(false);
    }
  };

  const pesos = (cents: number): number => cents / 100;
  const valueText = preview.totalValueCents === null
    ? "Costo pendiente de algunas entregas"
    : formatMoneyExact(pesos(preview.totalValueCents));
  const warehouseRows = preview.warehouse.filter((row) => Number.isFinite(row.before));
  const singleShelf = warehouseRows.length === 1 ? warehouseRows[0] : null;

  return (
    <Dialog
      open
      onClose={onClose}
      title="Corregir retiro"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          {preview.eligible ? (
            <Button variant="secondary" disabled={busy || !valid} onClick={() => void confirmed()}>
              Confirmar corrección
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-on-surface-soft">
          Retiro del {preview.physicalDate ?? "fecha no disponible"} · {preview.units}{" "}
          {preview.units === 1 ? "pieza vuelve" : "piezas vuelven"} al punto. El retiro original queda en el historial; la corrección registra su motivo.
        </p>

        {!preview.eligible && (
          <div role="alert" className="space-y-1">
            {preview.reasons.map((reason) => (
              <p key={reason} className="text-sm text-danger">{reason}</p>
            ))}
          </div>
        )}

        {/* AC1: the entries and quantities restored, with the before/after. */}
        <ul className="space-y-2">
          {preview.allocations.map((allocation) => (
            <li key={allocation.entryId} className="border-b border-rule pb-2">
              <p className="font-semibold break-words text-sm">
                {allocation.productName}
                {allocation.variantLabel !== "Sin variante" ? ` · ${allocation.variantLabel}` : ""}
                {" "}× {allocation.quantity}
              </p>
              <p className="text-sm">
                Punto {allocation.before} → {allocation.after}
                {singleShelf && ` · Almacén ${singleShelf.before} → ${singleShelf.after}`}
              </p>
              <p className="text-xs text-on-surface-soft">
                {allocation.unitCostCents === null
                  ? "Costo pendiente"
                  : `${formatMoneyExact(pesos(allocation.unitCostCents))} por pieza (costo histórico)`}
                {allocation.valueCents === null ? "" : ` · ${formatMoneyExact(pesos(allocation.valueCents))}`}
              </p>
            </li>
          ))}
        </ul>

        {warehouseRows.length > 1 && (
          <ul className="space-y-1">
            {warehouseRows.map((row) => (
              <li key={`${row.productId}|${row.variantId ?? ""}|${row.variantSizeId ?? ""}`} className="text-xs text-on-surface-soft">
                Almacén {row.before} → {row.after}
              </li>
            ))}
          </ul>
        )}

        <p className="text-sm">
          Valoración al costo histórico: <strong data-testid="withdraw-correction-value">{valueText}</strong>
        </p>
        <p className="text-sm text-on-surface-soft">
          Punto {preview.pointUnitsBefore} → {preview.pointUnitsAfter} piezas en total.
        </p>

        <TextField
          label="Fecha física del retiro original"
          value={preview.physicalDate ?? "No disponible"}
          disabled
        />
        <TextArea
          label="Motivo de la corrección"
          placeholder="Por qué se corrige este retiro (requerido)"
          value={motive}
          onChange={(e) => { setMotive(e.target.value); setError(null); }}
        />
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}
