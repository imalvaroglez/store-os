// #671 — preview and confirm a correction linked to its original surtido.
import { useMemo, useState } from "react";
import { Button, Dialog, SelectField, TextField } from "../../design-system";
import { uid } from "../../lib/ids";
import { formatMoneyExact, moneyToCents, parseAmount, sanitizeIntegerInput } from "../../lib/money";
import { stockCorrectionPreview, type StockCorrectionAfter } from "./pointInventoryModel";
import type { PointEntry, Product } from "../../types";
import type { CorrectPointStockingParams, CorrectPointStockingResult } from "../../app/firebase/pointFunctions";

function shelf(product: Product, variantId: string, sizeId: string) {
  const variant = (product.variants ?? []).find((item) => item.id === variantId);
  if (!variantId) return { available: product.quantityOnHand ?? 0, cost: product.cost };
  if (!variant) return { available: 0, cost: undefined };
  if (sizeId) {
    const size = variant.sizes?.find((item) => item.id === sizeId);
    return { available: size?.quantityOnHand ?? 0, cost: size?.cost ?? variant.cost };
  }
  return { available: variant.quantityOnHand ?? 0, cost: variant.cost };
}

export function PointStockCorrectionDialog({
  entry,
  product,
  onConfirm,
  onClose,
}: {
  entry: PointEntry;
  product: Product;
  onConfirm: (params: CorrectPointStockingParams) => Promise<CorrectPointStockingResult>;
  onClose: () => void;
}) {
  const [quantityText, setQuantityText] = useState(String(entry.quantity));
  const [priceText, setPriceText] = useState((entry.markedPriceCents / 100).toFixed(2));
  const [variantId, setVariantId] = useState(entry.variantId ?? "");
  const [sizeId, setSizeId] = useState(entry.variantSizeId ?? "");
  const [motive, setMotive] = useState("");
  const [intentId] = useState(() => uid());
  const [busy, setBusy] = useState(false);
  const [attemptLocked, setAttemptLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const quantity = Number(quantityText);
  const parsedPrice = parseAmount(priceText);
  let markedPriceCents: number | undefined;
  try {
    if (parsedPrice !== undefined) markedPriceCents = moneyToCents(parsedPrice);
  } catch {
    markedPriceCents = undefined;
  }
  const after: StockCorrectionAfter = {
    quantity,
    ...(variantId ? { variantId } : {}),
    ...(sizeId ? { variantSizeId: sizeId } : {}),
    markedPriceCents: markedPriceCents ?? 0,
  };
  const preview = stockCorrectionPreview(entry, after);
  const currentDimension = `${entry.variantId ?? ""}|${entry.variantSizeId ?? ""}`;
  const nextDimension = `${variantId}|${sizeId}`;
  const sameDimension = currentDimension === nextDimension;
  const sourceShelf = shelf(product, entry.variantId ?? "", entry.variantSizeId ?? "");
  const shelfTarget = shelf(product, variantId, sizeId);
  const unitsNeeded = sameDimension ? Math.max(0, quantity - entry.quantity) : quantity;
  const sourceCostCents = typeof sourceShelf.cost === "number" ? moneyToCents(sourceShelf.cost) : null;
  const destinationCostCents = typeof shelfTarget.cost === "number" ? moneyToCents(shelfTarget.cost) : null;
  const dimensionChanged = !sameDimension;
  const changed = quantity !== entry.quantity || dimensionChanged || markedPriceCents !== entry.markedPriceCents;
  const costPreserved = !dimensionChanged || (entry.unitCostCents != null &&
    sourceCostCents === entry.unitCostCents && destinationCostCents === entry.unitCostCents);
  const variant = (product.variants ?? []).find((item) => item.id === variantId);
  const sizeOptions = (variant?.sizes ?? []).map((item) => ({ value: item.id, label: item.size }));
  const previewVariant = (id: string, size: string) => {
    const color = product.variants?.find((item) => item.id === id);
    const sizeName = color?.sizes?.find((item) => item.id === size)?.size;
    return id ? `${color?.color ?? id}${sizeName ? ` · talla ${sizeName}` : " · sin talla"}` : "Sin variante";
  };
  const valid = Number.isSafeInteger(quantity) && quantity > 0 && Number.isSafeInteger(markedPriceCents) && markedPriceCents! > 0 &&
    changed && motive.trim().length > 0 && motive.trim().length <= 500 && unitsNeeded <= shelfTarget.available && costPreserved &&
    (!dimensionChanged || Boolean(variantId));
  const quantityNotice = unitsNeeded > shelfTarget.available
    ? `El almacén solo tiene ${shelfTarget.available} piezas disponibles en el destino.`
    : !costPreserved
      ? "El costo histórico del destino no coincide; no se puede reasignar esta entrada."
      : null;

  const confirmed = useMemo(() => async () => {
    if (!valid || !entry.originOperationId) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm({
        storeId: entry.storeId,
        pointId: entry.pointId,
        originalOperationId: entry.originOperationId,
        intentId,
        motive: motive.trim(),
        changes: [{
          entryId: entry.id,
          expected: {
            quantity: entry.quantity,
            variantId: entry.variantId ?? null,
            variantSizeId: entry.variantSizeId ?? null,
            markedPriceCents: entry.markedPriceCents,
          },
          after: {
            quantity,
            variantId: variantId || null,
            variantSizeId: sizeId || null,
            markedPriceCents: markedPriceCents!,
          },
        }],
      });
      onClose();
    } catch (cause) {
      const code = typeof cause === "object" && cause !== null && "code" in cause
        ? String((cause as { code?: unknown }).code ?? "")
        : "";
      const knownNoWriteRefusal = new Set([
        "functions/aborted", "functions/already-exists", "functions/failed-precondition",
        "functions/invalid-argument", "functions/not-found", "functions/permission-denied",
        "functions/unauthenticated",
      ]).has(code);
      if (!knownNoWriteRefusal) setAttemptLocked(true);
      setError(cause instanceof Error ? cause.message : "No se pudo corregir el surtido. Revisa y vuelve a intentar.");
    } finally {
      setBusy(false);
    }
  }, [valid, entry, intentId, motive, onConfirm, onClose, quantity, variantId, sizeId, markedPriceCents]);

  return (
    <Dialog open title="Corregir surtido" wide onClose={() => { if (!busy) onClose(); }} footer={(
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancelar</Button>
        <Button disabled={busy || !valid} onClick={() => void confirmed()}>{busy ? "Guardando…" : attemptLocked ? "Reintentar corrección" : "Confirmar corrección"}</Button>
      </div>
    )}>
      <div className="space-y-4">
        <p className="text-sm text-on-surface-soft">{entry.productName} · surtido original {entry.originOperationId}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="Cantidad corregida" inputMode="numeric" value={quantityText} disabled={busy || attemptLocked}
            onChange={(event) => setQuantityText(sanitizeIntegerInput(event.target.value))} />
          <TextField label="Precio de etiqueta corregido" inputMode="decimal" value={priceText} disabled={busy || attemptLocked}
            onChange={(event) => setPriceText(event.target.value)} />
          {(product.variants?.length ?? 0) > 0 ? (
            <>
              <SelectField label="Variante corregida" value={variantId} disabled={busy || attemptLocked} onChange={(value) => { setVariantId(value); setSizeId(""); }}
                options={[{ value: "", label: "Sin variante" }, ...(product.variants ?? []).map((item) => ({ value: item.id, label: item.color }))]} />
              {variant?.sizes?.length ? (
                <SelectField label="Talla corregida" value={sizeId} disabled={busy || attemptLocked} onChange={setSizeId}
                  options={[{ value: "", label: "Sin talla" }, ...sizeOptions]} />
              ) : null}
            </>
          ) : null}
        </div>
        <section aria-label="Vista previa de la corrección" className="space-y-1 rounded-lg bg-paper p-3 text-sm ring-1 ring-edge">
          <p className="font-semibold text-on-surface">Antes: {preview.unitsBefore} pzas · {previewVariant(entry.variantId ?? "", entry.variantSizeId ?? "")} · {formatMoneyExact(preview.markedPriceBeforeCents / 100)}</p>
          <p className="font-semibold text-on-surface">Después: {preview.unitsAfter} pzas · {previewVariant(variantId, sizeId)} · {formatMoneyExact(preview.markedPriceAfterCents / 100)}</p>
          <p className="text-on-surface-soft">Costo histórico unitario: {preview.historicalUnitCostCents == null ? "pendiente" : formatMoneyExact(preview.historicalUnitCostCents / 100)}</p>
          <p className="text-on-surface-soft">Valuación antes: {preview.valuationBeforeCents == null ? "pendiente" : formatMoneyExact(preview.valuationBeforeCents / 100)}</p>
          <p className="text-on-surface-soft">Valuación después: {preview.valuationAfterCents == null ? "pendiente" : formatMoneyExact(preview.valuationAfterCents / 100)}</p>
          <p className="text-on-surface-soft">Diferencia al costo histórico: {preview.valuationDeltaCents == null ? "pendiente" : formatMoneyExact(preview.valuationDeltaCents / 100)}</p>
          {quantityNotice ? <p role="alert" className="text-danger">{quantityNotice}</p> : null}
        </section>
        <TextField label="Motivo de la corrección" hint="Queda en el historial del punto. Máximo 500 caracteres." disabled={busy || attemptLocked}
          value={motive} onChange={(event) => setMotive(event.target.value.slice(0, 500))} />
        {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      </div>
    </Dialog>
  );
}
