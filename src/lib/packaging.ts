// #253 — suggest an order's packaging materials from the store's per-level
// profiles. Pure display/planning math: real charges always come from
// consuming the linked supplies (#184), never from these numbers.
// #427 — the preparation view extends the suggestion with per-MATERIAL
// already-consumed attribution, so reopening or retrying a preparation never
// loses or duplicates counts when two materials share one supply lot.
import type { LooseExpense, Order, StorePackaging, SupplyConsumption } from "../types";
import { supplyAvailableQuantity, supplyAverageUnitCostCents } from "./expenses";
import { moneyToCents } from "./money";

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
  /** B3: this order already consumed this material on a DIFFERENT supply lot
   * than the currently linked one — the unit estimate and availability shown
   * describe the new lot only, so the charge-relevant cost is not verifiable
   * from a single lot («unknown is never zero»). */
  rotatedLot: boolean;
};

export type PackagingPrepView = {
  lines: PackagingPrepLine[];
  status: "none" | "pending" | "partial" | "registered";
  /** Planning-only total in pesos of the still-pending units. */
  estimatedPendingTotal: number;
  /** B2 (devolución 13-dic): the SAME total in integer cents — consumers
   * must subtract profit in cents, never round a pesos round-trip. */
  estimatedPendingTotalCents: number;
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
  // B3 (devolución Testing 13-dic): consumption evidence is collected across
  // EVERY expense of this store, not only the lot each line is currently
  // linked to — rotating a material to a new lot («Cambiar lote») must never
  // make the units already consumed on the previous lot vanish (and thereby
  // re-invite a double consumption of the same material).
  const consumedByMaterial = new Map<string, { units: number; lots: Set<string> }>();
  for (const expense of expenses) {
    if (expense.storeId !== order.storeId || !expense.supply) continue;
    for (const consumption of expense.supply.consumptions ?? []) {
      if (consumption.orderId !== order.id || !consumption.materialId) continue;
      const entry = consumedByMaterial.get(consumption.materialId) ?? { units: 0, lots: new Set<string>() };
      entry.units += qty(consumption);
      entry.lots.add(expense.id);
      consumedByMaterial.set(consumption.materialId, entry);
    }
  }
  const materialHasMultiLotConsumption = (materialId: string) =>
    (consumedByMaterial.get(materialId)?.lots.size ?? 0) > 1;
  // N4 (devolución Testing 13-dic): LEGACY consumptions carry no materialId —
  // index them per LOT so a lot with legacy history keeps its attribution:
  // the order's legacy units on a material's OTHER lots count as cross-lot
  // evidence, so a rotated link with legacy history is never re-offered.
  const legacyByLot = new Map<string, number>();
  for (const [expenseId, list] of byExpense) {
    for (const consumption of list) {
      if (consumption.materialId) continue;
      legacyByLot.set(expenseId, (legacyByLot.get(expenseId) ?? 0) + qty(consumption));
    }
  }
  // B3: the order consumed this material on a lot OTHER than the one the
  // material is currently linked to — i.e. the link rotated after (or while)
  // consumption started. Historical evidence must not vanish, and the pending
  // cost is not verifiable from the new lot alone.
  const materialConsumedOffLinkedLot = (materialId: string, linkedLot: string) => {
    const entry = consumedByMaterial.get(materialId);
    if (!entry || entry.lots.size === 0) return false;
    return ![...entry.lots].every((lot) => lot === linkedLot);
  };
  for (const line of suggestion.lines) {
    // Mayor (devolución 13-dic): a material whose supply link was REMOVED but
    // that keeps this order's consumption history must not fall back to
    // already = 0 (which would re-offer and double-charge the same units) —
    // the historical evidence still counts.
    let already = (byExpense.get(line.supplyExpenseId ?? "") ?? [])
      .filter((c) => c.materialId === line.materialId)
      .reduce((sum, c) => sum + qty(c), 0);
    if (line.supplyExpenseId == null) {
      already = Math.max(already, consumedByMaterial.get(line.materialId)?.units ?? 0);
    }
    // N4: this order's LEGACY units consumed on lots OTHER than the currently
    // linked one — cross-lot evidence even when no consumption carries the
    // materialId, so rotation with legacy history behaves exactly like the
    // materialId case (B3): units preserved, cost unverifiable, no capture.
    const legacyOffLot = [...legacyByLot.entries()]
      .filter(([lot]) => lot !== (line.supplyExpenseId ?? ""))
      .reduce((sum, [, units]) => sum + units, 0);
    const legacyOnLinkedLot = legacyByLot.get(line.supplyExpenseId ?? "") ?? 0;
    const rotatedLot = line.supplyExpenseId != null
      && (materialConsumedOffLinkedLot(line.materialId, line.supplyExpenseId)
        || (legacyOffLot > 0 && legacyOnLinkedLot === 0));
    if (rotatedLot || materialHasMultiLotConsumption(line.materialId)) {
      // The suggestion line carries one lot, but the order consumed this
      // material elsewhere: count the cross-lot total so the view never
      // re-offers units the order already consumed (B3 double-count).
      const crossLot = (consumedByMaterial.get(line.materialId)?.units ?? 0) + (legacyOffLot > 0 ? legacyOffLot : 0);
      already = Math.max(already, crossLot);
    }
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
    // B3: the pending units would be charged on the NEW lot — its unit cost
    // says nothing about the cost already charged on the previous one, so the
    // line-level estimate is unverifiable when the link rotated.
    // Mayor (devolución 13-dic): a non-finite/negative plan estimate is an
    // UNREADABLE figure (never charged as $0) — moneyToCents throws on it.
    const planEstimateCents = () => {
      if (line.estimatedCost === undefined) return null;
      if (typeof line.estimatedCost !== "number" || !Number.isFinite(line.estimatedCost) || line.estimatedCost < 0) return null;
      return moneyToCents(line.estimatedCost);
    };
    const unitEstimateCents = rotatedLot ? null : expense
      ? supplyEstimateCents(expense)
      : planningOnly ? planEstimateCents() : null;
    // B2 (devolución 13-dic): the WHOLE preparation's charge-relevant cost is
    // unverifiable once any line rotated lots or lost its cost — the total
    // stops being presented as complete money («unknown is never zero»).
    if (rotatedLot) pendingEstimateUnknown = true;
    if (already > 0) consumedCount += 1;
    if (pendingUnits > 0) {
      pendingCount += 1;
      // Unknown when the charge-relevant cost is unverifiable: a broken link,
      // an unreadable lot, a rotated lot (the new lot's cost says nothing
      // about the cost already charged on the previous one), or even the
      // planning figure being absent — never $0.00.
      const unknownCost = rotatedLot
        || (unitEstimateCents === null && (!planningOnly || line.estimatedCost === undefined));
      if (unknownCost) pendingEstimateUnknown = true;
      if (!rotatedLot) pendingTotalCents += pendingUnits * (unitEstimateCents ?? 0);
    }
    lines.push({
      ...line,
      alreadyUnits: already,
      pendingUnits,
      available: expense ? supplyAvailableQuantity(expense) : null,
      unitEstimateCents,
      linked: Boolean(expense),
      planningOnly,
      rotatedLot,
    });
  }
  const status = lines.length === 0
    ? "none"
    : pendingCount === 0
      ? "registered"
      : consumedCount > 0
        ? "partial"
        : "pending";
  return {
    lines,
    status,
    estimatedPendingTotal: pendingTotalCents / 100,
    estimatedPendingTotalCents: pendingTotalCents,
    estimatedPendingTotalKnown: !pendingEstimateUnknown,
  };
}

/** #427 — stable consumption id: order + material + attempt index. Retrying
 * the same intended preparation reuses the id, so consumeSupplyTx's
 * dedupe-by-id makes an ambiguous failure safe to retry without duplicating. */
export function prepConsumptionId(orderId: string, materialId: string, attempt: number): string {
  // No "sup-" prefix: the order charge derives its id as `sup_${consumption.id}`,
  // so this stays one canonical chain prep-<order>-<material>-<attempt>.
  return `prep-${orderId}-${materialId}-${Math.max(0, Math.round(attempt))}`;
}
