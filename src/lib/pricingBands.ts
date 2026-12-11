// #280 — the band-table PROPOSAL generator for the pricing-strategy screen.
// Deterministic and explainable: same input ⇒ same proposal, and every choice
// (number of bands, limits, prices) travels with its plain-Spanish reason.
//
// Grounding rules inherited from #254 and the PO's 2026-11-09 spec:
// - a piece's band is decided by its ACQUISITION cost alone (packaging never
//   jumps bands); packaging enters the commercial base cost used to judge
//   contribution, never the band limits.
// - current prices are EVIDENCE, not truth: medians anchor the proposal but
//   outliers are excluded and weak bands stay "pendiente" — nothing invented.
// - statistical support (how many SKUs back a band) is kept SEPARATE from the
//   commercial confidence of each tier's price (orders back Iconic; Regular is
//   a reference pending physical-point validation).
import { baseCostForTier } from "./pricingRules";
import { moneyToCents } from "./money";
import type { Product, StorePackaging } from "../types";

// --- Tuning parameters (documented in the spec; deterministic, no randomness).
export const BANDS_PARAMS = {
  maxBands: 6,
  minBandSkus: 4, // a band with fewer SKUs invalidates the candidate
  minBandShare: 0.15, // ...or with <15% of the category
  cutSnapToleranceCents: 300, // snap a cut to a commercial edge within $3
  bigRangeCents: 20000, // ≥$200 range ⇒ limits snap to $10 instead of $5
  separationMin: 0.15, // adjacent medians must differ ≥15% for a cut to "separate"
  separationFull: 0.35, // relative gap that earns full separation score
  proposalPriceStep: 10, // prices propose on Fer's commercial $10 ladder
  strongPriceEvidence: 3, // band needs ≥3 current prices to call its median solid
} as const;

export type BandSupport = "high" | "medium" | "low";
export type PriceSupport = "strong" | "weak" | "pending";
export type TierEvidence = "orders" | "prices" | "reference";

export type BandMember = {
  id: string;
  name: string;
  cost: number;
  inStock: boolean; // P0-1: below-cost pieces are triaged by stock status
  currentPrices: Record<string, number | undefined>;
};

/** P0-1: a piece whose PROPOSED price for a tier lands under its full base
 *  cost. Surfaced for an explicit commercial decision (exception or write-off
 *  conversation) — the band's prices are NEVER raised to hide an outlier. */
export type BelowCostMember = {
  member: BandMember;
  tiers: Array<{ tierId: string; price: number; baseCost: number }>;
};

export type BandProposal = {
  min: number; // pesos, [min, max) — the first band starts at 0
  max?: number; // undefined = open last band
  skuCount: number;
  members: BandMember[];
  prices: Record<string, number | null>; // pesos; null = pendiente (no evidence)
  priceSupport: Record<string, PriceSupport>;
  minContribution: Record<string, number | null>; // price − worst-case base cost
  belowCost: BelowCostMember[];
};

export type CategoryAnalysis = {
  skuCount: number;
  withCost: number;
  withCostInStock: number; // P1: historical catalog vs sellable inventory
  withoutCost: number;
  unitsOnHand: number;
  soldOut: number;
  costMin?: number;
  costMax?: number;
  costMedian?: number;
  distinctCosts: number;
  outliers: number;
  priceOutliersByTier: Record<string, number>;
};

export type KOption = { k: number; status: "chosen" | "valid" | "rejected"; reason: string };

export type CategoryProposal = {
  analysis: CategoryAnalysis;
  support: BandSupport;
  supportReason: string;
  bands: BandProposal[] | null;
  kSummary: KOption[];
  chosenReason: string;
  warnings: string[];
};

export type BandTier = { id: string; label: string };
export type BandProduct = Pick<Product, "id" | "name" | "categoryIds" | "cost"> & {
  prices?: Record<string, number>;
  quantityOnHand?: number;
};

/** Commercial confidence per tier: orders back Iconic (its channel dominates
 * history), prices alone back Girly, Regular is a reference until physical
 * points provide demand evidence. Non-canonical labels default to "prices". */
export function tierEvidence(label: string): TierEvidence {
  const normalized = label.toLowerCase();
  if (normalized.includes("iconic") || normalized.includes("emprendedora") || normalized.includes("reseller")) return "orders";
  if (normalized.includes("girly") || normalized.includes("mayoreo") || normalized.includes("wholesale")) return "prices";
  return "reference";
}

/** Per-piece packaging materials of a tier WITHOUT an estimated cost — a gap
 * that makes every base cost / contribution for that tier incomplete. The
 * engine's baseCostForTier prices them at 0; we surface the gap instead of
 * pretending the number is trustworthy. */
export function packagingGaps(packaging: StorePackaging | undefined, tierId: string): string[] {
  const materials = new Map((packaging?.materials ?? []).map((m) => [m.id, m]));
  return (packaging?.byTier?.[tierId]?.perPiece ?? [])
    .filter((line) => {
      const material = materials.get(line.materialId);
      const cost = material?.estimatedCost;
      return cost == null || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(line.units) || line.units < 0;
    })
    .map((line) => materials.get(line.materialId)?.name ?? line.materialId);
}

/** True when the tier has NO per-piece packaging profile at all. PO rule
 *  (2026-11-09): acquisition alone must NEVER be presented as the complete
 *  commercial cost — an unconfigured profile makes every base cost and
 *  contribution for that tier PRELIMINARY until Fer configures Empaques. */
export function packagingConfigured(packaging: StorePackaging | undefined, tierId: string): boolean {
  return (packaging?.byTier?.[tierId]?.perPiece?.length ?? 0) > 0;
}

function percentileCents(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + Math.round((sorted[hi] - sorted[lo]) * (pos - lo));
}

const toCents = (amount: number) => moneyToCents(amount)
const toPesos = (cents: number) => Math.round(cents) / 100;

function medianCents(values: number[]): number {
  return percentileCents([...values].sort((a, b) => a - b), 0.5);
}

function iqrOutliersCents(sorted: number[]): number[] {
  if (sorted.length < 4) return [];
  const q1 = percentileCents(sorted, 0.25);
  const q3 = percentileCents(sorted, 0.75);
  const iqr = q3 - q1;
  const lo = q1 - 1.5 * iqr;
  const hi = q3 + 1.5 * iqr;
  return sorted.filter((c) => c < lo || c > hi);
}

function modeShare(values: number[]): number {
  if (values.length === 0) return 0;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const best = Math.max(...counts.values());
  return best / values.length;
}

/** Descriptive stats for one category (shown even when no bands are proposed). */
export function analyzeCategory(products: BandProduct[], categoryId: string, tiers: BandTier[]): CategoryAnalysis {
  const inCategory = products.filter((p) => p.categoryIds?.[0] === categoryId);
  const withCost = inCategory.filter((p) => typeof p.cost === "number" && Number.isFinite(p.cost) && p.cost > 0) as Array<BandProduct & { cost: number }>;
  const costs = withCost.map((p) => toCents(p.cost)).sort((a, b) => a - b);
  const priceOutliersByTier: Record<string, number> = {};
  for (const tier of tiers) {
    const prices = withCost.map((p) => p.prices?.[tier.id]).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    priceOutliersByTier[tier.id] = iqrOutliersCents(prices.map(toCents).sort((a, b) => a - b)).length;
  }
  return {
    skuCount: inCategory.length,
    withCost: withCost.length,
    withCostInStock: withCost.filter((p) => (p.quantityOnHand ?? 0) > 0).length,
    withoutCost: inCategory.length - withCost.length,
    unitsOnHand: inCategory.reduce((acc, p) => acc + (typeof p.quantityOnHand === "number" ? p.quantityOnHand : 0), 0),
    soldOut: inCategory.filter((p) => p.quantityOnHand === 0).length,
    costMin: costs.length > 0 ? toPesos(costs[0]) : undefined,
    costMax: costs.length > 0 ? toPesos(costs[costs.length - 1]) : undefined,
    costMedian: costs.length > 0 ? toPesos(percentileCents(costs, 0.5)) : undefined,
    distinctCosts: new Set(costs).size,
    outliers: iqrOutliersCents(costs).length,
    priceOutliersByTier,
  };
}

type Cut = number; // cents, strictly between the category's min and max cost

/** Snap a raw cut to a commercial limit: an OBSERVED cost edge within the
 * tolerance first (evidence Fer already uses), else a multiple of $5/$10.
 * Falls back to the raw cut when nothing commercial is close enough. When the
 * cut must stay inside a natural gap (lo, hi), a snap outside the gap is
 * discarded — the boundary keeps separating the two cost groups. */
function commercialCut(rawCents: Cut, observedCosts: number[], rangeCents: number, gap?: { lo: number; hi: number }): Cut {
  const tolerance = BANDS_PARAMS.cutSnapToleranceCents;
  const withinGap = (value: number) => (gap ? value > gap.lo && value < gap.hi : true);
  // Closest observed edge within tolerance (NOT the first one): a raw cut of
  // $22 must snap to the $22 edge, not drift down to $20 and die at the min.
  const observed = observedCosts.reduce<number | undefined>(
    (best, c) => (Math.abs(c - rawCents) <= tolerance && (best === undefined || Math.abs(c - rawCents) < Math.abs(best - rawCents)) ? c : best),
    undefined
  );
  if (observed !== undefined && withinGap(observed)) return observed;
  const step = rangeCents >= BANDS_PARAMS.bigRangeCents ? 1000 : 500;
  const snapped = Math.round(rawCents / step) * step;
  if (Math.abs(snapped - rawCents) <= tolerance && withinGap(snapped)) return snapped;
  return withinGap(rawCents) ? rawCents : gap ? Math.floor((gap.lo + gap.hi) / 2) : rawCents;
}

/** Natural gaps in the cost distribution: consecutive distinct costs whose
 * relative jump exceeds `naturalGapRatio`. Cut candidates land at each gap's
 * midpoint, so bands follow the category's real structure instead of blind
 * quantiles (a 60/40 split hides the boundary from the median). */
function naturalGaps(observedCosts: number[]): Array<{ lo: number; hi: number; weight: number }> {
  const gaps: Array<{ lo: number; hi: number; weight: number }> = [];
  for (let i = 1; i < observedCosts.length; i += 1) {
    const lo = observedCosts[i - 1];
    const hi = observedCosts[i];
    if (lo > 0 && (hi - lo) / lo >= 0.25) gaps.push({ lo, hi, weight: hi - lo });
  }
  return gaps.sort((a, b) => b.weight - a.weight || a.lo - b.lo);
}

type Candidate = { k: number; cuts: Cut[]; groups: number[][] }; // groups = cost cents per band
type CandidateScore = { candidate: Candidate; separation: number; cohesion: number; score: number };

/** Split the sorted costs by ascending cuts; null when a band comes out empty. */
function splitByCuts(costs: number[], cuts: Cut[]): number[][] | null {
  const groups: number[][] = [];
  let start = 0;
  for (const cut of [...cuts, Infinity]) {
    const index = cut === Infinity ? costs.length : costs.findIndex((c, i) => i >= start && c >= cut);
    if (index <= start) return null; // empty band after snapping
    groups.push(costs.slice(start, index));
    start = index;
  }
  return groups;
}

function buildCandidate(k: number, costs: number[], observedCosts: number[]): Candidate | null {
  if (k === 1) return { k, cuts: [], groups: [costs] };
  const rangeCents = costs[costs.length - 1] - costs[0];
  // Two cut-set variants per k, tried in order — a single big outlier gap
  // (e.g. one $222 piece over a $50 cluster) must not kill the k and force a
  // trivial one-band table for the whole category.
  //   (a) structure first: the k−1 largest natural gaps, quantiles topping up;
  //   (b) pure quantiles (i/k), commercially snapped.
  const variants: Cut[][] = [];
  const natural: Cut[] = [];
  for (const gap of naturalGaps(observedCosts)) {
    if (natural.length >= k - 1) break;
    const midpoint = gap.lo + Math.floor((gap.hi - gap.lo) / 2);
    natural.push(commercialCut(midpoint, observedCosts, rangeCents, gap));
  }
  const quantile: Cut[] = [];
  for (let i = 1; i < k; i += 1) {
    const cut = commercialCut(percentileCents(costs, i / k), observedCosts, rangeCents);
    if (cut > costs[0] && cut < costs[costs.length - 1] && !quantile.some((c) => Math.abs(c - cut) < 1)) quantile.push(cut);
  }
  const toppedUp = [...natural];
  for (const cut of quantile) {
    if (toppedUp.length >= k - 1) break;
    if (!toppedUp.some((c) => Math.abs(c - cut) < 1)) toppedUp.push(cut);
  }
  variants.push(toppedUp, quantile);
  for (const cuts of variants) {
    if (cuts.length !== k - 1) continue;
    cuts.sort((a, b) => a - b);
    const groups = splitByCuts(costs, cuts);
    // A variant is only usable when NO band fragments (one $222 outlier over
    // a $50 cluster must not force a one-band table for the whole category).
    if (groups && fragments(groups, costs.length) === 0) return { k, cuts, groups };
  }
  return null; // not enough honest boundaries for k bands
}

function minAdjacentGap(groups: number[][]): number {
  let min = Infinity;
  for (let i = 1; i < groups.length; i += 1) {
    const prev = medianCents(groups[i - 1]);
    const next = medianCents(groups[i]);
    if (prev <= 0) return 0;
    min = Math.min(min, (next - prev) / prev);
  }
  return groups.length === 1 ? Infinity : min;
}

function fragments(groups: number[][], total: number): number {
  return groups.filter((g) => g.length < BANDS_PARAMS.minBandSkus || g.length / total < BANDS_PARAMS.minBandShare).length;
}

/**
 * Propose a band table for one category, or explain why it cannot. Pure:
 * same products ⇒ same proposal. All money arithmetic runs in integer cents;
 * limits and prices come back in pesos.
 */
export function proposeCategoryBands(input: {
  products: BandProduct[];
  categoryId: string;
  tiers: BandTier[];
  packaging?: StorePackaging;
}): CategoryProposal | null {
  const { products, categoryId, tiers, packaging } = input;
  const analysis = analyzeCategory(products, categoryId, tiers);
  const inCategory = products.filter((p) => p.categoryIds?.[0] === categoryId);
  const withCost = inCategory.filter((p): p is BandProduct & { cost: number } => typeof p.cost === "number" && Number.isFinite(p.cost) && p.cost > 0);

  // Statistical support of the STRUCTURE (band count/limits), separate from
  // each tier's price confidence.
  let support: BandSupport;
  let supportReason: string;
  if (analysis.withCost >= 20 && analysis.distinctCosts >= 5) {
    support = "high";
    supportReason = `${analysis.withCost} piezas con costo y ${analysis.distinctCosts} costos distintos: distribución con buen soporte (${analysis.withCostInStock} de ellas con existencia ahora mismo).`;
  } else if (analysis.withCost >= 8 && analysis.distinctCosts >= 3) {
    support = "medium";
    supportReason = `${analysis.withCost} piezas con costo y ${analysis.distinctCosts} costos distintos: soporte medio (${analysis.withCostInStock} de ellas con existencia ahora mismo).`;
  } else if (analysis.withCost >= 4) {
    support = "low";
    supportReason = `Solo ${analysis.withCost} piezas con costo (${analysis.distinctCosts} costos distintos): propuesta con confianza baja.`;
  } else {
    return {
      analysis,
      support: "low",
      supportReason: `Muestra insuficiente (${analysis.withCost} piezas con costo): no se propone tabla.`,
      bands: null,
      kSummary: [],
      chosenReason: "",
      warnings: analysis.withoutCost > 0 ? [`${analysis.withoutCost} piezas sin costo confiable no reciben precio sugerido.`] : [],
    };
  }

  const costs = withCost.map((p) => toCents(p.cost)).sort((a, b) => a - b);
  const observedCosts = [...new Set(costs)].sort((a, b) => a - b);

  // Compare k = 1..maxBands explicitly; k=1 only stays eligible when no k≥2
  // candidate both validates and separates costs by ≥ separationMin.
  // Category-level price outliers (IQR per tier) are excluded from every band
  // median so one stray price never drags a proposal.
  const outlierPricesByTier = new Map<string, Set<number>>();
  for (const tier of tiers) {
    const prices = withCost
      .map((p) => p.prices?.[tier.id])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      .map(toCents)
      .sort((a, b) => a - b);
    outlierPricesByTier.set(tier.id, new Set(iqrOutliersCents(prices)));
  }
  const scored: CandidateScore[] = [];
  const kSummary: KOption[] = [];
  for (let k = 1; k <= BANDS_PARAMS.maxBands; k += 1) {
    const candidate = buildCandidate(k, costs, observedCosts);
    if (!candidate) {
      kSummary.push({ k, status: "rejected", reason: "los cortes comerciales dejarían una banda vacía o desordenada" });
      continue;
    }
    const frag = fragments(candidate.groups, costs.length);
    if (frag > 0) {
      kSummary.push({
        k,
        status: "rejected",
        reason: `${frag} banda(s) quedarían con menos de ${BANDS_PARAMS.minBandSkus} piezas o del 15% de la categoría`,
      });
      continue;
    }
    const separation = minAdjacentGap(candidate.groups);
    const cohesion = candidate.groups.reduce((acc, _group, index) => {
      // Price cohesion: how uniformly Fer already prices each group, per tier.
      const members = membersOfGroups(withCost, candidate, index);
      const shares = tiers
        .map((t) => modeShare(members.map((m) => m.currentPrices[t.id]).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0).map(toCents)))
        .filter((s) => s > 0);
      return acc + (shares.length > 0 ? shares.reduce((a, b) => a + b, 0) / shares.length : 0.5);
    }, 0);
    const cohesionScore = cohesion / candidate.groups.length;
    const separationScore = Math.min(1, separation / BANDS_PARAMS.separationFull);
    const score = 0.5 * separationScore + 0.35 * cohesionScore + 0.15 * (1 / k);
    scored.push({ candidate, separation, cohesion: cohesionScore, score });
    kSummary.push({
      k,
      status: "valid",
      reason:
        k === 1
          ? "una sola banda"
          : `separación mínima entre bandas ${Math.round(separation * 100)}%, precios parejos dentro de banda ${Math.round(cohesionScore * 100)}%`,
    });
  }

  const separating = scored.filter((s) => s.candidate.k >= 2 && s.separation >= BANDS_PARAMS.separationMin);
  if (scored.length === 0) {
    return {
      analysis,
      support,
      supportReason,
      bands: null,
      kSummary,
      chosenReason: "",
      warnings: ["Ningún número de bandas produce una tabla válida para esta categoría."],
    };
  }
  // Anti-trivial rule: when some k≥2 genuinely separates costs, k=1 leaves the
  // table. Otherwise k=1 competes normally (tie → smaller k wins).
  const eligible = separating.length > 0 ? scored.filter((s) => s.candidate.k > 1) : scored;
  const best = eligible.reduce((acc, s) => (s.score > acc.score + 1e-9 ? s : acc), eligible[0]);
  for (const option of kSummary) {
    if (option.k === best.candidate.k) option.status = "chosen";
    else if (option.status === "valid" && option.k === 1 && separating.length > 0) {
      option.status = "rejected";
      option.reason = "hay cortes que sí separan los costos: una sola banda escondería la diferencia";
    }
  }
  const chosenReason =
    best.candidate.k === 1
      ? "Los costos de la categoría están tan juntos que una sola banda los representa bien."
      : `Elegidas ${best.candidate.k} bandas: mejor equilibrio entre separar grupos de costo, respetar los precios que ya cobras dentro de cada grupo y mantener la tabla fácil de administrar.`;

  // Limits in pesos: first band opens at 0, last band stays open.
  const limits = best.candidate.cuts.map(toPesos);
  let bands: BandProposal[] = best.candidate.groups.map((_, index) => {
    const min = index === 0 ? 0 : limits[index - 1];
    const max = index < best.candidate.groups.length - 1 ? limits[index] : undefined;
    const members = membersOfGroups(withCost, best.candidate, index).sort(
      (a, b) => a.cost - b.cost || a.name.localeCompare(b.name)
    );
    return buildBand(min, max, members, tiers, packaging, outlierPricesByTier);
  });
  let consolidationNote = "";
  if (bands.length > 1) {
    // P1: bands that would charge IDENTICAL prices for every level carry no
    // commercial distinction — consolidate into one open band instead of
    // administering a split that changes nothing (Italian Bracelet case).
    const priceSignature = (band: BandProposal) => JSON.stringify(tiers.map((t) => band.prices[t.id] ?? null));
    const anyPrice = bands.some((b) => tiers.some((t) => b.prices[t.id] != null));
    if (anyPrice && bands.every((b) => priceSignature(b) === priceSignature(bands[0]))) {
      const allMembers = bands.flatMap((b) => b.members).sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));
      bands = [buildBand(0, undefined, allMembers, tiers, packaging, outlierPricesByTier)];
      consolidationNote =
        " Las bandas separaban costos pero cobrarían lo mismo en todos los niveles: se consolidó en una sola banda hasta que quieras cobrar distinto por rango.";
      // Keep the alternatives list consistent with the collapsed table.
      for (const option of kSummary) {
        if (option.k === 1) {
          option.status = "chosen";
          option.reason = "una sola banda: los grupos separaban costos pero cobraban lo mismo (consolidada)";
        } else if (option.status === "chosen") {
          option.status = "rejected";
          option.reason = "cobrarían lo mismo en todos los niveles: se consolidó en una sola banda";
        }
      }
    }
  }

  const warnings: string[] = [];
  for (const tier of tiers) {
    const gaps = packagingGaps(packaging, tier.id);
    if (gaps.length > 0) {
      warnings.push(`Costo base de ${tier.label} incompleto: faltan costos de empaque (${gaps.join(", ")}). Contribuciones preliminares.`);
    } else if (!packagingConfigured(packaging, tier.id)) {
      warnings.push(
        `Empaque individual de ${tier.label} sin configurar: el costo base es SOLO adquisición. Configúralo en Productos → Empaques para ver contribuciones completas.`
      );
    }
  }
  // P0-1: pieces the PROPOSING prices would leave under their full base cost.
  // Named per band for an explicit commercial decision — never absorbed by
  // raising the whole band.
  const belowCostTotal = bands.reduce((acc, band) => acc + band.belowCost.length, 0);
  if (belowCostTotal > 0) {
    const withStock = bands.reduce((acc, band) => acc + band.belowCost.filter((b) => b.member.inStock).length, 0);
    warnings.push(
      `${belowCostTotal} pieza(s) quedarían con precio sugerido bajo su costo base (${withStock} con existencia): revisa cada una y decide una excepción o ajuste puntual antes de aplicar precios.`
    );
  }
  const canonical = canonicalTiers(tiers);
  if (canonical) {
    for (const band of bands) {
      const r = band.prices[canonical.regular];
      const g = band.prices[canonical.girly];
      const i = band.prices[canonical.iconic];
      if (r != null && g != null && i != null && !(r > g && g > i)) {
        warnings.push(`En la banda ${bandLabel(band)} la mediana actual no respeta Regular > Girly > Iconic: decisión pendiente de Fer.`);
      }
    }
  }
  if (analysis.withoutCost > 0) {
    warnings.push(`${analysis.withoutCost} piezas sin costo confiable quedan fuera de la tabla (sin precio sugerido).`);
  }

  return { analysis, support, supportReason, bands, kSummary, chosenReason: chosenReason + consolidationNote, warnings };
}

function membersOfGroups(withCost: Array<BandProduct & { cost: number }>, candidate: Candidate, groupIndex: number): BandMember[] {
  const cuts = [...candidate.cuts, Infinity];
  return withCost
    .filter((p) => {
      const cents = toCents(p.cost);
      const index = cuts.findIndex((cut) => cents < cut);
      return (index === -1 ? candidate.groups.length - 1 : index) === groupIndex;
    })
    .map((p) => ({ id: p.id, name: p.name, cost: p.cost, inStock: (p.quantityOnHand ?? 0) > 0, currentPrices: p.prices ?? {} }));
}

/**
 * #531: per-band evidence for the table the operator ACTUALLY has in front of
 * them — the draft's limits and prices — recomputed from the same primitives
 * proposeCategoryBands uses (members by cost range, packaging-inclusive base
 * cost, per-tier price support). The auto proposal's bands are only a STARTING
 * POINT: pairing them positionally with an edited/saved table showed members,
 * contributions and below-cost lists of the WRONG band, and the stale figures
 * survived the save. Prices here are the DRAFT's own (what Fer typed), so
 * contributions and below-cost reflect the decision being made; a missing
 * price keeps its tier pending instead of inventing a median.
 */
export function evidenceForTable(
  input: { products: BandProduct[]; categoryId: string; tiers: BandTier[]; packaging?: StorePackaging },
  limits: Array<{ min: number; max?: number }>,
  prices: Record<string, Array<number | null>>
): BandProposal[] {
  const { products, categoryId, tiers, packaging } = input;
  const withCost = products.filter(
    (p): p is BandProduct & { cost: number } =>
      p.categoryIds?.[0] === categoryId && typeof p.cost === "number" && p.cost > 0
  );

  // Same category-level outlier exclusion the proposal applies, so one stray
  // price never flips a band's support either.
  const outlierPricesByTier = new Map<string, Set<number>>();
  for (const tier of tiers) {
    const values = withCost
      .map((p) => p.prices?.[tier.id])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      .map(toCents)
      .sort((a, b) => a - b);
    outlierPricesByTier.set(tier.id, new Set(iqrOutliersCents(values)));
  }

  return limits.map((limit, index) => {
    const minCents = toCents(limit.min);
    const maxCents = limit.max === undefined ? undefined : toCents(limit.max);
    const members = withCost
      .filter((p) => {
        const cents = toCents(p.cost);
        return cents >= minCents && (maxCents === undefined || cents < maxCents);
      })
      .map((p) => ({ id: p.id, name: p.name, cost: p.cost, inStock: (p.quantityOnHand ?? 0) > 0, currentPrices: p.prices ?? {} }))
      .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));

    const bandPrices: Record<string, number | null> = {};
    const priceSupport: Record<string, PriceSupport> = {};
    const minContribution: Record<string, number | null> = {};
    for (const tier of tiers) {
      const draftPrice = prices[tier.id]?.[index] ?? null;
      bandPrices[tier.id] = draftPrice;
      const outliers = outlierPricesByTier.get(tier.id) ?? new Set<number>();
      const evidenceCount = members
        .map((m) => m.currentPrices[tier.id])
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
        .map(toCents)
        .filter((cents) => !outliers.has(cents)).length;
      priceSupport[tier.id] = evidenceCount === 0 ? "pending" : evidenceCount >= BANDS_PARAMS.strongPriceEvidence ? "strong" : "weak";
      // Worst case inside THIS band: the most expensive member's full base cost.
      const worstBase = members.length > 0 ? Math.max(...members.map((m) => baseCostForTier({ cost: m.cost }, tier.id, packaging) ?? 0)) : 0;
      minContribution[tier.id] = draftPrice === null || members.length === 0 ? null : toPesos(toCents(draftPrice) - toCents(worstBase));
    }
    const belowCost = members
      .map((member) => {
        const tiersBelow = tiers
          .map((tier) => {
            const price = bandPrices[tier.id];
            if (price === null) return null;
            const base = baseCostForTier({ cost: member.cost }, tier.id, packaging);
            if (base === undefined || !(price < base)) return null;
            return { tierId: tier.id, price, baseCost: base };
          })
          .filter((entry): entry is { tierId: string; price: number; baseCost: number } => entry !== null);
        return { member, tiers: tiersBelow };
      })
      .filter((entry) => entry.tiers.length > 0);
    return {
      min: limit.min,
      max: limit.max,
      skuCount: members.length,
      members,
      prices: bandPrices,
      priceSupport,
      minContribution,
      belowCost,
    };
  });
}

/**
 * #531: the data-driven cut «Dividir» would apply to a band — midpoint of the
 * member costs inside (min, max), or +50 over the start for an empty band.
 * Returns null when NO valid cut exists: every piece shares the band's own
 * start cost, or the midpoint would leave one side EMPTY of pieces (a
 * useless sub-band — the same "banda vacía" the proposal's k-candidates
 * reject). The editor disables the button and says why instead of silently
 * doing nothing (or worse, splitting into an empty band).
 */
export function bandSplitCut(band: { min: number; max?: number }, memberCosts: number[]): number | null {
  const inBand = memberCosts.filter((c) => c > 0 && c >= band.min && (band.max === undefined || c < band.max));
  const cut =
    inBand.length > 0
      ? moneyToCents((Math.min(...inBand) + Math.max(...inBand)) / 2) / 100
      : moneyToCents(band.min + 50) / 100;
  if (!(cut > band.min)) return null;
  if (band.max !== undefined && !(cut < band.max)) return null;
  if (inBand.length > 0) {
    const below = inBand.filter((c) => c < cut).length;
    if (below === 0 || below === inBand.length) return null;
  }
  return cut;
}

function buildBand(
  min: number,
  max: number | undefined,
  members: BandMember[],
  tiers: BandTier[],
  packaging: StorePackaging | undefined,
  outlierPricesByTier: Map<string, Set<number>>
): BandProposal {
  const prices: Record<string, number | null> = {};
  const priceSupport: Record<string, PriceSupport> = {};
  const minContribution: Record<string, number | null> = {};
  for (const tier of tiers) {
    const outliers = outlierPricesByTier.get(tier.id) ?? new Set<number>();
    const values = members
      .map((m) => m.currentPrices[tier.id])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      .map(toCents)
      .filter((cents) => !outliers.has(cents));
    if (values.length === 0) {
      prices[tier.id] = null;
      priceSupport[tier.id] = "pending";
      minContribution[tier.id] = null;
      continue;
    }
    const raw = medianCents(values);
    const step = BANDS_PARAMS.proposalPriceStep * 100;
    // P1: a median already sitting on a $0/$5 ending is a price Fer uses
    // deliberately — keep it instead of dragging it to the $10 ladder.
    const proposed = raw % 500 === 0 ? Math.max(step, raw) : Math.max(step, Math.round(raw / step) * step);
    prices[tier.id] = toPesos(proposed);
    priceSupport[tier.id] = values.length >= BANDS_PARAMS.strongPriceEvidence ? "strong" : "weak";
    // Worst case inside the band: the most expensive member's full base cost.
    const baseCosts = members.map((m) => baseCostForTier({ cost: m.cost }, tier.id, packaging));
    const hasUnknownBase = baseCosts.some((cost) => cost === undefined || !Number.isFinite(cost) || cost < 0);
    minContribution[tier.id] = hasUnknownBase
      ? null
      : toPesos(proposed - toCents(Math.max(...baseCosts as number[])));
  }
  // P0-1: members whose proposed price for ANY tier is under that tier's full
  // base cost, with the offending tiers listed for the exception decision.
  const belowCost = members
    .map((member) => {
      const tiersBelow = tiers
        .map((tier) => {
          const price = prices[tier.id];
          if (price === null) return null;
          const base = baseCostForTier({ cost: member.cost }, tier.id, packaging);
          if (base === undefined || !Number.isFinite(base) || base < 0 || !(price < base)) return null;
          return { tierId: tier.id, price, baseCost: base };
        })
        .filter((entry): entry is { tierId: string; price: number; baseCost: number } => entry !== null);
      return { member, tiers: tiersBelow };
    })
    .filter((entry) => entry.tiers.length > 0);
  return { min, max, skuCount: members.length, members, prices, priceSupport, minContribution, belowCost };
}

export function canonicalTiers(tiers: BandTier[]): { regular: string; girly: string; iconic: string } | null {
  const find = (needle: string, ...more: string[]) =>
    tiers.find((t) => [needle, ...more].some((n) => t.label.toLowerCase().includes(n)))?.id ?? null;
  const regular = find("regular", "menudeo", "retail");
  const girly = find("girly", "mayoreo");
  const iconic = find("iconic", "emprendedora");
  return regular && girly && iconic ? { regular, girly, iconic } : null;
}

export function bandLabel(band: { min: number; max?: number }): string {
  return band.max === undefined ? `desde $${band.min}` : `$${band.min} a $${band.max}`;
}
