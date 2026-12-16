// #672 — pure model behind the withdrawal-correction dialog: the client-side
// mirror of `correctWithdrawFromPoint`'s eligibility rules, so the dialog
// shows a meaningful preview BEFORE the server's authoritative transaction
// re-validates everything. The server remains the only writer; this model
// only decides what to offer and what to explain. Money is integer cents;
// quantities are integers; an unknown value is never treated as zero.
import type { PointEntry, PointOperation, Product } from "../../types";

/** The original withdrawal to correct, plus every piece the preview needs. */
export type WithdrawCorrectionInput = {
  operation: PointOperation;
  /** The point's entries and OTHER live operations, current client state. */
  entries: PointEntry[];
  operations: PointOperation[];
  products: Product[];
  /** Months authorized as closed (YYYY-MM) — corrections refuse them. */
  closedMonths: string[];
};

export type WithdrawCorrectionAllocation = {
  entryId: string;
  quantity: number;
  /** Pieces that entry still holds after reverting the withdrawal (before → after). */
  before: number;
  after: number;
  productName: string;
  variantLabel: string;
  unitCostCents: number | null;
  /** Valuation of THIS allocation at the entry's historical cost. */
  valueCents: number | null;
};

export type WithdrawCorrectionPreview = {
  eligible: boolean;
  /** Every blocking reason, human-readable (Spanish UI). Empty when eligible. */
  reasons: string[];
  allocations: WithdrawCorrectionAllocation[];
  units: number;
  /** Σ allocation values at historical cost; null while any cost is unknown. */
  totalValueCents: number | null;
  /** Warehouse pieces per dimension before → after (AC1 antes/después). */
  warehouse: Array<{
    productId: string;
    variantId?: string;
    variantSizeId?: string;
    before: number;
    after: number;
  }>;
  pointUnitsBefore: number;
  pointUnitsAfter: number;
  physicalDate: string | null;
  alreadyCorrected: boolean;
};

function entryAllocationsOf(operation: PointOperation): Array<{ entryId: string; quantity: number }> {
  return Array.isArray(operation.entryAllocations) ? operation.entryAllocations : [];
}

/** The traced balance of one entry, EXCLUDING the withdrawal being corrected:
 * consumedQty minus every other live movement's allocation on that entry.
 * Mirrors the server: later withdrawals and non-annulled cuts hold pieces;
 * a prior correction of ANOTHER withdrawal releases them (negative). */
export function tracedBalanceExcluding(
  entryId: string,
  entries: PointEntry[],
  operations: PointOperation[],
  excludeOperationId: string
): number | null {
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry || !Number.isSafeInteger(entry.consumedQty)) return null;
  let held = 0;
  for (const op of operations) {
    if (op.id === excludeOperationId) continue;
    if (op.kind === "correccion-retiro") {
      for (const reversion of op.reversions ?? []) {
        if (reversion.entryId === entryId && Number.isSafeInteger(reversion.quantity)) held -= reversion.quantity;
      }
      continue;
    }
    const allocations =
      op.kind === "retiro"
        ? entryAllocationsOf(op)
        : op.kind === "corte" && op.status !== "anulado"
          ? [...(op.saleAllocations ?? []), ...(op.writeOffAllocations ?? [])].flatMap((group) => group.allocations ?? [])
          : [];
    for (const allocation of allocations) {
      if (allocation.entryId === entryId && Number.isSafeInteger(allocation.quantity)) held += allocation.quantity;
    }
  }
  return entry.consumedQty - held;
}

/** Warehouse shelf pieces of one dimension. Mirrors shelfOf: an absent
 * variant id is the plain product; an absent size is the variant itself. */
export function shelfQuantity(product: Product | undefined, variantId?: string, sizeId?: string): number | null {
  if (!product) return null;
  if (!variantId) return Number.isSafeInteger(product.quantityOnHand) ? product.quantityOnHand! : null;
  const variant = (product.variants ?? []).find((item) => item.id === variantId);
  if (!variant) return 0;
  if (!sizeId) return Number.isSafeInteger(variant.quantityOnHand) ? variant.quantityOnHand! : null;
  const size = (variant.sizes ?? []).find((item) => item.id === sizeId);
  return Number.isSafeInteger(size?.quantityOnHand) ? size!.quantityOnHand! : 0;
}

/** AC1 preview: the entries and quantities this correction would restore,
 * warehouse before/after, point before/after and the historical-cost
 * valuation in exact cents. Fail-closed: every unknown blocks with a reason. */
export function withdrawCorrectionPreview(input: WithdrawCorrectionInput): WithdrawCorrectionPreview {
  const { operation, entries, operations, products, closedMonths } = input;
  const reasons: string[] = [];
  const before: number[] = [];
  const after: number[] = [];
  const allocations: WithdrawCorrectionAllocation[] = [];
  let units = 0;
  let totalValueCents: number | null = 0;

  const original = entryAllocationsOf(operation);
  const alreadyCorrected = operations.some((op) => op.kind === "correccion-retiro" && op.operationId === operation.id);
  const physicalDate = operation.physicalDate ?? null;

  if (operation.kind !== "retiro") {
    reasons.push("La operación no es un retiro.");
  }
  if (alreadyCorrected) {
    reasons.push("Este retiro ya tiene una corrección registrada; revisa su historial.");
  }
  if (physicalDate === null) {
    reasons.push("El retiro original no conserva su fecha física; requiere revisión antes de corregirlo.");
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(physicalDate) || Number.isNaN(Date.parse(physicalDate))) {
    reasons.push("La fecha física del retiro original no es una fecha real.");
  } else if (closedMonths.includes(physicalDate.slice(0, 7))) {
    reasons.push("El mes de la fecha física del retiro está cerrado; el cierre autorizado conserva sus cifras.");
  }
  if (original.length === 0) {
    reasons.push("El retiro original no conserva sus asignaciones; requiere revisión antes de corregirlo.");
  }

  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const productById = new Map(products.map((product) => [product.id, product]));
  const warehouse = new Map<string, { productId: string; variantId?: string; variantSizeId?: string; before: number; after: number }>();

  for (const allocation of original) {
    const entry = entryById.get(allocation.entryId);
    if (!entry) {
      reasons.push("Una entrega del retiro original ya no está disponible; no se puede corregir.");
      before.push(0);
      after.push(0);
      continue;
    }
    const left = Math.max(0, entry.quantity - entry.consumedQty);
    const traced = tracedBalanceExcluding(allocation.entryId, entries, operations, operation.id);
    if (traced === null || traced < allocation.quantity) {
      reasons.push("Las piezas retiradas ya fueron usadas en movimientos posteriores; no se puede corregir este retiro.");
    }
    // Warehouse: the shelf loses the pieces that came back. Unknown shelf =
    // blocked (unknown is never zero).
    const product = productById.get(entry.productId);
    const shelfKey = `${entry.productId}|${entry.variantId ?? ""}|${entry.variantSizeId ?? ""}`;
    const shelf = warehouse.get(shelfKey) ?? {
      productId: entry.productId,
      ...(entry.variantId ? { variantId: entry.variantId } : {}),
      ...(entry.variantSizeId ? { variantSizeId: entry.variantSizeId } : {}),
      before: shelfQuantity(product, entry.variantId, entry.variantSizeId) ?? Number.NaN,
      after: shelfQuantity(product, entry.variantId, entry.variantSizeId) ?? Number.NaN,
    };
    if (!Number.isFinite(shelf.before)) {
      reasons.push("La disponibilidad del almacén para una entrega no es legible; no se puede corregir.");
    } else if (shelf.after - allocation.quantity < 0) {
      reasons.push("El almacén ya no tiene las piezas exactas que regresaban del retiro; revisa el historial antes de corregir.");
    }
    shelf.after -= allocation.quantity;
    warehouse.set(shelfKey, shelf);

    const unitCost = Number.isSafeInteger(entry.unitCostCents) && entry.unitCostCents! >= 0 ? entry.unitCostCents! : null;
    const value = unitCost !== null ? unitCost * allocation.quantity : null;
    if (value === null) totalValueCents = null;
    else if (totalValueCents !== null && !Number.isSafeInteger(totalValueCents + value)) totalValueCents = null;
    else if (totalValueCents !== null) totalValueCents += value;

    const variantLabel = entry.variantId
      ? `${entry.variantColor ?? entry.variantId}${entry.variantSize ? ` · talla ${entry.variantSize}` : ""}`
      : "Sin variante";
    allocations.push({
      entryId: entry.id,
      quantity: allocation.quantity,
      before: left,
      after: left + allocation.quantity,
      productName: entry.productName,
      variantLabel,
      unitCostCents: unitCost,
      valueCents: value,
    });
    before.push(left);
    after.push(left + allocation.quantity);
    units += allocation.quantity;
  }

  const pointUnitsBefore = before.reduce((sum, value) => sum + value, 0);
  const pointUnitsAfter = after.reduce((sum, value) => sum + value, 0);

  return {
    eligible: reasons.length === 0,
    reasons: [...new Set(reasons)],
    allocations,
    units,
    totalValueCents,
    warehouse: [...warehouse.values()],
    pointUnitsBefore,
    pointUnitsAfter,
    physicalDate,
    alreadyCorrected,
  };
}
