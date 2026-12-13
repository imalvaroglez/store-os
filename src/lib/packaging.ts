// #253 — suggest an order's packaging materials from the store's per-level
// profiles. Pure display/planning math: real charges always come from
// consuming the linked supplies (#184), never from these numbers.
// #427 — the preparation view extends the suggestion with per-MATERIAL
// already-consumed attribution, so reopening or retrying a preparation never
// loses or duplicates counts when two materials share one supply lot.
import type { LooseExpense, Order, StorePackaging, SupplyConsumption } from "../types";
import { supplyAvailableQuantity, supplyAverageUnitCostCents } from "./expenses";

/** Commercial estimate rounded to cents. Real consumption still distributes
 * each remaining cent through supplyChargeCents, preserving the exact outlay. */
export function supplyEstimateCents(expense: LooseExpense): number | null {
  // B1 (devolución Testing 13-dic): a NON-finite or negative amount is an
  // unreadable cost, never $0.00 — unknown is never zero.
  const raw = expense.amount;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const quantity = expense.supply?.quantityInitial;
  if (!Number.isSafeInteger(quantity) || (quantity ?? 0) <= 0) return null;
  try {
    const average = supplyAverageUnitCostCents(expense);
    return Number.isSafeInteger(average) && average >= 0 ? average : null;
  } catch {
    return null;
  }
}

export type PackagingSuggestionLine = {
  materialId: string;
  name: string;
  units: number;
  estimatedCost?: number;
  supplyExpenseId?: string;
};

export type PackagingSuggestion = {
  lines: PackagingSuggestionLine[];
  estimatedCostTotal: number;
  /** Pieces per price level present in the order (informational). */
  perPieceByTier: { tier: string; pieces: number }[];
};

/**
 * The tier is resolved PER LINE (mixed-level orders exist: 9% of real orders),
 * falling back to `fallbackTier` for lines without one. perPiece materials
 * multiply by that level's pieces; perOrder materials are taken from the
 * DOMINANT level (most pieces; tie → first in line order) and applied exactly
 * ONCE per order, regardless of how many pieces or levels it has.
 */
export function suggestOrderPackaging(input: {
  order: Pick<Order, "items">;
  packaging: StorePackaging | undefined;
  fallbackTier?: string;
}): PackagingSuggestion {
  const { order, packaging, fallbackTier } = input;
  if (!packaging || packaging.materials.length === 0) {
    return { lines: [], estimatedCostTotal: 0, perPieceByTier: [] };
  }
  const piecesByTier = new Map<string, number>();
  for (const item of order.items ?? []) {
    const qty = Math.max(0, Math.round(Number(item.quantity) || 0));
    if (qty <= 0) continue;
    const tier = item.priceTier ?? fallbackTier ?? "";
    piecesByTier.set(tier, (piecesByTier.get(tier) ?? 0) + qty);
  }
  const unitsByMaterial = new Map<string, number>();
  for (const [tier, pieces] of piecesByTier) {
    for (const line of packaging.byTier?.[tier]?.perPiece ?? []) {
      const units = Math.max(0, Math.round(line.units)) * pieces;
      if (units > 0) {
        unitsByMaterial.set(line.materialId, (unitsByMaterial.get(line.materialId) ?? 0) + units);
      }
    }
  }
  let dominant: string | null = null;
  let max = -1;
  for (const [tier, pieces] of piecesByTier) {
    if (pieces > max) {
      max = pieces;
      dominant = tier;
    }
  }
  if (dominant != null) {
    for (const line of packaging.byTier?.[dominant]?.perOrder ?? []) {
      const units = Math.max(0, Math.round(line.units));
      if (units > 0) {
        unitsByMaterial.set(line.materialId, (unitsByMaterial.get(line.materialId) ?? 0) + units);
      }
    }
  }
  const lines: PackagingSuggestionLine[] = [];
  let total = 0;
  for (const material of packaging.materials) {
    const units = unitsByMaterial.get(material.id);
    if (!units) continue;
    total += units * (material.estimatedCost ?? 0);
    lines.push({
      materialId: material.id,
      name: material.name,
      units,
      ...(material.estimatedCost !== undefined ? { estimatedCost: material.estimatedCost } : {}),
      ...(material.supplyExpenseId ? { supplyExpenseId: material.supplyExpenseId } : {}),
    });
  }
  return {
    lines,
    estimatedCostTotal: total,
    perPieceByTier: [...piecesByTier.entries()].map(([tier, pieces]) => ({ tier, pieces })),
  };
}

export type PackagingPrepLine = PackagingSuggestionLine & {
  /** Units this order already consumed, attributed to THIS material. */
  alreadyUnits: number;
  /** Suggested units still to prepare. */
  pendingUnits: number;
  /** Available units of the linked supply (null when unlinked/missing). */
  available: number | null;
  /** Rounded average unit cost of the linked lot, else the material's plan
   * estimate in cents; null when neither exists. Planning only — the real
   * charge distributes each lot's remaining cents (supplyChargeCents). */
  unitEstimateCents: number | null;
  /** The material's supply link resolves to a visible expense of this store. */
  linked: boolean;
  /** B2: no supply link configured — planning-only by design (never charges). */
  planningOnly: boolean;
};

export type PackagingPrepView = {
  lines: PackagingPrepLine[];
  status: "none" | "pending" | "partial" | "registered";
  /** Planning-only total in pesos of the still-pending units. */
  estimatedPendingTotal: number;
  /** False when any pending line lacks a verifiable unit cost (F3: unknown ≠ 0). */
  estimatedPendingTotalKnown: boolean;
};

/**
 * #427 — what this order's preparation still needs. Attribution rules:
 * consumptions carrying `materialId` count for exactly that material (even
 * when several materials share one supply lot); legacy consumptions without
 * it are attributed by lot, applied to the suggestion's lines of that lot in
 * order — the pre-#427 semantics, kept so history never shifts.
 */
export function packagingPrepView(input: {
  order: Pick<Order, "items" | "id" | "storeId">;
  packaging: StorePackaging | undefined;
  expenses: LooseExpense[];
  fallbackTier?: string;
}): PackagingPrepView {
  const suggestion = suggestOrderPackaging(input);
  const { order, expenses } = input;
  // Index this order's consumptions per expense lot.
  const byExpense = new Map<string, SupplyConsumption[]>();
  for (const expense of expenses) {
    if (expense.storeId !== order.storeId || !expense.supply) continue;
    for (const consumption of expense.supply.consumptions ?? []) {
      if (consumption.orderId !== order.id) continue;
      const list = byExpense.get(expense.id) ?? [];
      list.push(consumption);
      byExpense.set(expense.id, list);
    }
  }
  const qty = (consumption: SupplyConsumption) => Math.max(0, Math.round(Number(consumption.quantity) || 0));
  // Legacy units (no materialId) left to attribute per lot, in consumption order.
  const legacyByExpense = new Map<string, number>();
  for (const [expenseId, list] of byExpense) {
    const legacy = list.filter((c) => !c.materialId).reduce((sum, c) => sum + qty(c), 0);
    if (legacy > 0) legacyByExpense.set(expenseId, legacy);
  }
  const lines: PackagingPrepLine[] = [];
  let pendingTotalCents = 0;
  // F3: an unverifiable unit cost never sums as zero — the pending estimate is
  // flagged unknown instead («unknown is never zero»).
  let pendingEstimateUnknown = false;
  let consumedCount = 0;
  let pendingCount = 0;
  for (const line of suggestion.lines) {
    let already = (byExpense.get(line.supplyExpenseId ?? "") ?? [])
      .filter((c) => c.materialId === line.materialId)
      .reduce((sum, c) => sum + qty(c), 0);
    // Legacy units of this lot feed the first suggestion line that references it.
    const legacy = legacyByExpense.get(line.supplyExpenseId ?? "") ?? 0;
    if (legacy > 0) {
      const applied = Math.min(legacy, Math.max(0, line.units - already));
      already += applied;
      const rest = legacy - applied;
      if (rest > 0) legacyByExpense.set(line.supplyExpenseId ?? "", rest);
      else legacyByExpense.delete(line.supplyExpenseId ?? "");
    }
    const expense = line.supplyExpenseId
      ? expenses.find((e) => e.id === line.supplyExpenseId && e.storeId === order.storeId && e.supply)
      : undefined;
    const pendingUnits = Math.max(0, line.units - already);
    // B2 (devolución 13-dic): a BROKEN link (supplyExpenseId set but the
    // expense is missing/foreign) reads as UNKNOWN — never the plan figure.
    // A material with NO supply link is planning-only by design: it never
    // charges, so its plan estimate cannot make the real cost unknown.
    const planningOnly = !line.supplyExpenseId;
    const unitEstimateCents = expense
      ? supplyEstimateCents(expense)
      : planningOnly && line.estimatedCost !== undefined ? Math.round(line.estimatedCost * 100) : null;
    if (already > 0) consumedCount += 1;
    if (pendingUnits > 0) {
      pendingCount += 1;
      // Unknown when the charge-relevant cost is unverifiable (broken link or
      // unreadable lot) OR when even the planning figure is absent — the card
      // has no number to show, never $0.00.
      if (unitEstimateCents === null && (!planningOnly || line.estimatedCost === undefined)) pendingEstimateUnknown = true;
      pendingTotalCents += pendingUnits * (unitEstimateCents ?? 0);
    }
    lines.push({
      ...line,
      alreadyUnits: already,
      pendingUnits,
      available: expense ? supplyAvailableQuantity(expense) : null,
      unitEstimateCents,
      linked: Boolean(expense),
      planningOnly,
    });
  }
  const status = lines.length === 0
    ? "none"
    : pendingCount === 0
      ? "registered"
      : consumedCount > 0
        ? "partial"
        : "pending";
  return { lines, status, estimatedPendingTotal: pendingTotalCents / 100, estimatedPendingTotalKnown: !pendingEstimateUnknown };
}

/** #427 — stable consumption id: order + material + attempt index. Retrying
 * the same intended preparation reuses the id, so consumeSupplyTx's
 * dedupe-by-id makes an ambiguous failure safe to retry without duplicating. */
export function prepConsumptionId(orderId: string, materialId: string, attempt: number): string {
  // No "sup-" prefix: the order charge derives its id as `sup_${consumption.id}`,
  // so this stays one canonical chain prep-<order>-<material>-<attempt>.
  return `prep-${orderId}-${materialId}-${Math.max(0, Math.round(attempt))}`;
}
