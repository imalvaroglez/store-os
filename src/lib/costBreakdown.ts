import { orderAmountCents } from "./orderMoney";

// #987 — pure presentation layer over the close's canonical cost
// contributions. The engine's rows carry NO product identity, so identity
// resolves from the HISTORICAL order lines only (the evidence the close
// itself consumed); the current catalog, current names and current prices
// are never consulted. Presentation-only: recognition, snapshots and the
// sealed fingerprint are untouched.

export type CostChannel = "directo" | "partner" | "puntos" | "indeterminado";

export const COST_CHANNEL_LABELS: Record<CostChannel, string> = {
  directo: "Pedidos directos",
  partner: "Partners",
  puntos: "Puntos de venta",
  indeterminado: "Canal no determinable",
};

export type CostGroupMode = "product" | "order" | "channel";
export type CostSortKey = "amount" | "units" | "date";

/** Identity confidence per row. `uniform` = product certain, variant/units
 * not attributable; `byname` = no historical line backs the name. */
export type CostIdentityState = "resolved" | "uniform" | "byname" | "ambiguous" | "nature";

export interface CostRowLike {
  date: string;
  reference: string;
  orderId?: string;
  pointId?: string;
  corteId?: string;
  customerName?: string;
  concept: string;
  productName?: string;
  amountCents: number;
  evidence?: "verified" | "pending" | "inherited";
  cut?: { pointId: string; corteId: string; date: string; label: string };
}

export interface CostOrderItemMeta {
  productId?: string;
  variantId?: string;
  variantColor?: string;
  variantSize?: string;
  productName: string;
  quantity: number;
  cost?: number;
}

export interface CostOrderMeta {
  id: string;
  folioLabel: string;
  partner: boolean;
  customerName?: string;
  items: CostOrderItemMeta[];
}

export interface ResolvedCostRow extends CostRowLike {
  channel: CostChannel;
  identity: CostIdentityState;
  productId?: string;
  variantId?: string;
  variantLabel?: string;
  /** Accredited units of this row; null = adjustment/no attribution. */
  units: number | null;
  isReversal: boolean;
  orderFolio?: string;
  orderPartner?: boolean;
}

export interface CostGroup {
  id: string;
  title: string;
  subtitle?: string;
  rows: ResolvedCostRow[];
  totalCents: number;
  /** null when no row in the group carries accredited units. */
  unitsTotal: number | null;
  /** Cost attributable to accredited units only (reversals/adjustments out). */
  attributableCents: number | null;
  /** Weighted historical average, rounded ONLY for display — never to
   * reconstruct the total. null renders as «—». */
  avgUnitCostCents: number | null;
}

const NATURE_TITLE = "Sin producto identificado";
const BYNAME_TITLE = "Identidad no disponible";
const AMBIGUOUS_TITLE = "Identidad no determinable";
const NO_ORDER_TITLE = "Sin pedido identificado";
const REVERSAL_PREFIX = "Costo reversible";

/** Canonical search folding: accents, diacritics (ñ→n) and case collapse. */
export function foldAccents(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("es-MX");
}

function variantLabelOf(item: CostOrderItemMeta): string | undefined {
  return [item.variantColor, item.variantSize].filter(Boolean).join(" · ") || undefined;
}

/**
 * Resolves identity/channel/units for every cost row. Amount disambiguation
 * accepts any whole quantity q ≤ item.quantity with unit×q == |amount| so a
 * post-sale reversal (unit×returned pieces) matches its own line too.
 */
export function resolveCostRows(rows: CostRowLike[], orders: CostOrderMeta[]): ResolvedCostRow[] {
  const byId = new Map(orders.map(order => [order.id, order]));
  const resolveQuantity = (item: CostOrderItemMeta, amount: number): number | null => {
    if (!(typeof item.cost === "number" && Number.isFinite(item.cost))) return null;
    const unitCents = orderAmountCents(item.cost, 1);
    if (unitCents <= 0) return null;
    const quantity = Math.abs(amount) / unitCents;
    return Number.isInteger(quantity) && quantity >= 1 && quantity <= item.quantity ? quantity : null;
  };
  return rows.map((row) => {
    const isReversal = row.concept.startsWith(REVERSAL_PREFIX);
    const base: ResolvedCostRow = {
      ...row, identity: "nature", channel: "indeterminado",
      units: null, isReversal,
    };
    const pointRow = row.cut || (row.pointId && row.corteId && !row.orderId);
    if (pointRow) return { ...base, channel: "puntos" };
    if (!row.orderId) return base;

    const order = byId.get(row.orderId);
    // A row referencing an order missing from the map has NO determinable
    // channel — the contract forbids defaulting it to "directo".
    const channel: CostChannel = order ? (order.partner ? "partner" : "directo") : "indeterminado";
    const withChannel = { ...base, channel, orderFolio: order?.folioLabel, orderPartner: order?.partner };
    const candidates = order?.items.filter(item => item.productName === row.productName) ?? [];
    if (!order || candidates.length === 0) return { ...withChannel, identity: "byname" };

    const matches = candidates.filter(item => resolveQuantity(item, row.amountCents) !== null);
    const pool = matches.length > 0 ? matches : candidates;
    if (matches.length === 1) {
      const item = matches[0];
      return {
        ...withChannel, identity: "resolved",
        productId: item.productId, variantId: item.variantId, variantLabel: variantLabelOf(item),
        units: isReversal ? null : item.quantity,
      };
    }
    const productIds = new Set(pool.map(item => item.productId));
    if (productIds.size > 1 || productIds.has(undefined)) return { ...withChannel, identity: "ambiguous" };
    const productId = pool[0].productId!;
    const variantIds = new Set(pool.map(item => item.variantId));
    if (variantIds.size > 1 || variantIds.has(undefined)) {
      const labels = [...new Set(pool.map(variantLabelOf).filter(Boolean))] as string[];
      return {
        ...withChannel, identity: "uniform", productId,
        variantLabel: labels.join(" · ") || undefined, units: null,
      };
    }
    const quantities = new Set(pool.map(item => item.quantity));
    return {
      ...withChannel, identity: "resolved", productId, variantId: pool[0].variantId,
      variantLabel: variantLabelOf(pool[0]),
      units: isReversal || quantities.size > 1 ? null : pool[0].quantity,
    };
  });
}

export interface CostFilterOptions {
  query?: string;
  channel?: CostChannel | "all";
}

export function filterCostRows(rows: ResolvedCostRow[], options: CostFilterOptions): ResolvedCostRow[] {
  const { query, channel } = options;
  return rows.filter(row => {
    if (channel && channel !== "all" && row.channel !== channel) return false;
    const needle = query?.trim();
    if (!needle) return true;
    const haystack = foldAccents([
      row.concept, row.productName ?? "", row.reference, row.customerName ?? "",
      row.orderFolio ?? "", row.variantLabel ?? "",
    ].join(" "));
    return haystack.includes(foldAccents(needle));
  });
}

const rowSort = (a: ResolvedCostRow, b: ResolvedCostRow): number =>
  b.date.localeCompare(a.date)
  || a.reference.localeCompare(b.reference, "es-MX")
  || a.concept.localeCompare(b.concept, "es-MX");

function summarize(rows: ResolvedCostRow[]): Pick<CostGroup, "totalCents" | "unitsTotal" | "attributableCents" | "avgUnitCostCents"> {
  const totalCents = rows.reduce((sum, row) => sum + row.amountCents, 0);
  const unitsRows = rows.filter(row => row.units !== null);
  const unitsTotal = unitsRows.length ? unitsRows.reduce((sum, row) => sum + (row.units ?? 0), 0) : null;
  const attributableCents = unitsRows.length
    ? unitsRows.reduce((sum, row) => sum - row.amountCents, 0)
    : null;
  const avgUnitCostCents = unitsTotal !== null && unitsTotal > 0 && attributableCents !== null && attributableCents > 0
    ? Math.round(attributableCents / unitsTotal)
    : null;
  return { totalCents, unitsTotal, attributableCents, avgUnitCostCents };
}

/** Groups resolved rows by the chosen dimension. Without filters the group
 * sums add back EXACTLY the canonical total (cent-exact invariant). */
export function buildCostGroups(rows: ResolvedCostRow[], mode: CostGroupMode, sort: CostSortKey = "amount"): CostGroup[] {
  const groups = new Map<string, CostGroup>();
  const push = (id: string, title: string, subtitle: string | undefined, rows: ResolvedCostRow[]) => {
    const sorted = [...rows].sort(rowSort);
    groups.set(id, { id, title, subtitle, rows: sorted, ...summarize(sorted) });
  };
  if (mode === "product") {
    const buckets = new Map<string, ResolvedCostRow[]>();
    for (const row of rows) {
      const key = row.identity === "resolved" || row.identity === "uniform"
        ? `${row.productId}|${row.variantId ?? ""}`
        : `__${row.identity}`;
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    for (const [key, bucket] of buckets) {
      const first = bucket[0];
      if (first.identity === "nature") push(key, NATURE_TITLE, undefined, bucket);
      else if (first.identity === "byname") push(key, BYNAME_TITLE, undefined, bucket);
      else if (first.identity === "ambiguous") push(key, AMBIGUOUS_TITLE, undefined, bucket);
      else {
        push(key, first.productName ?? first.concept, first.variantLabel, bucket);
      }
    }
  } else if (mode === "order") {
    const buckets = new Map<string, ResolvedCostRow[]>();
    for (const row of rows) {
      const key = row.orderId && !row.pointId && !row.corteId
        ? `order:${row.orderId}`
        : row.cut || row.corteId ? `cut:${row.cut?.corteId ?? row.corteId}` : "__noOrder";
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    for (const [key, bucket] of buckets) {
      const first = bucket[0];
      if (key === "__noOrder") push(key, NO_ORDER_TITLE, undefined, bucket);
      else if (key.startsWith("cut:")) {
        // The traced label already reads "Corte · …" — never duplicate it.
        const label = first.cut?.label ?? first.concept;
        push(key, label, undefined, bucket);
      } else {
        const customers = [...new Set(bucket.map(row => row.customerName).filter(Boolean))];
        const dates = bucket.map(row => row.date).sort();
        const when = dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} → ${dates[dates.length - 1]}`;
        const subtitle = [customers.join(", ") || first.customerName, when].filter(Boolean).join(" · ");
        push(key, first.orderFolio ?? first.reference, subtitle, bucket);
      }
    }
  } else {
    const buckets = new Map<CostChannel, ResolvedCostRow[]>();
    for (const row of rows) {
      const bucket = buckets.get(row.channel) ?? [];
      bucket.push(row);
      buckets.set(row.channel, bucket);
    }
    for (const [channel, bucket] of buckets) push(channel, COST_CHANNEL_LABELS[channel], undefined, bucket);
  }
  const list = [...groups.values()];
  const lastActivity = (group: CostGroup) => group.rows.reduce((latest, row) => row.date > latest ? row.date : latest, "");
  const titleCompare = (a: CostGroup, b: CostGroup) => a.title.localeCompare(b.title, "es-MX") || a.id.localeCompare(b.id);
  if (sort === "units") {
    list.sort((a, b) => (b.unitsTotal ?? -1) - (a.unitsTotal ?? -1) || a.totalCents - b.totalCents || titleCompare(a, b));
  } else if (sort === "date") {
    list.sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)) || a.totalCents - b.totalCents || titleCompare(a, b));
  } else {
    list.sort((a, b) => a.totalCents - b.totalCents || titleCompare(a, b));
  }
  return list;
}
