import type { Order, Product, ProductVariant, Store, VariantSize } from "../types";
import {
  committedBreakdownForProduct,
  orderWillHoldPieces,
  pendingDeliveryLines,
  stockDimensionKey,
} from "./inventory";
import { effectiveOrderStatus, orderItems } from "./orders";
import { isVariantProduct, totalStock, variantHasSizes, variantStock } from "./variants";
import { publicAvailabilitySignal, type AvailabilitySignal } from "./publicAvailability";

// #887 increment 2 — early-detection diagnostics: PURE functions that classify
// anomalies over canonical in-memory record shapes (orders, products, public
// projections). Evaluation only: no Firestore access, no listeners, no
// production scans, no cost, no auto-fix. Callers feed data they already
// loaded (an authorized local export; see docs/inventario-diagnostico.md).
//
// Every finding is surfaced regardless of size — FINANCIAL-INTEGRITY: materiality
// sets severity and operational impact, never whether a difference is disclosed.
// Severity (high/medium) is operational impact per kind; it never gates anything.
//
// Classification (issue #887 "Detección temprana"):
// - verifiable_logic_anomaly: the records alone prove the contradiction.
// - requires_physical_evidence: plausible records that only a physical count /
//   operator confirmation can judge (it may be a legitimate state).
// - untraceable_data: the records cannot be attributed to a live identity or
//   projection; no correction is possible without restoring identity first.

export type InventoryFindingKind =
  | "cancelled_with_orphan_commitment"
  | "delivery_beyond_items"
  | "negative_availability"
  | "committed_untraceable_dimension"
  | "mark_stock_contradiction"
  | "public_signal_divergence"
  | "public_projection_missing";

export type FindingClassification =
  | "verifiable_logic_anomaly"
  | "requires_physical_evidence"
  | "untraceable_data";

export type InventoryFindingSeverity = "high" | "medium";

export type InventoryFinding = {
  kind: InventoryFindingKind;
  classification: FindingClassification;
  /** Operational impact. All findings are surfaced; severity never filters. */
  severity: InventoryFindingSeverity;
  /** Store scope when the source record carries one. */
  storeId?: string;
  /** Canonical doc ids: [orderId], [productId], or [productId, orderId]. */
  ids: string[];
  /** Stock dimension (stockDimensionKey) when the finding is per-dimension. */
  dimension?: string;
  /** What the approved rules say should hold (Spanish, operator-facing). */
  expected: string;
  /** What the records actually show (Spanish, operator-facing). */
  observed: string;
  /** Canonical record/field the evidence comes from. */
  evidencePath: string;
  /** Next action through EXISTING mechanisms — never an auto-fix. */
  remediation: string;
};

// ---------------------------------------------------------------------------
// 1. Cancelled orders still holding pieces without a release witness (#859)
// ---------------------------------------------------------------------------

/**
 * A cancelled order whose pending pieces are still held with no
 * `reservationRelease` witness. Exact hold rule: `orderWillHoldPieces`
 * (src/lib/inventory.ts) — money-backed cancellations hold until the trusted
 * callable releases them (#883); the witness proves it happened exactly once.
 * A money-backed cancellation without the witness is the #859 symptom class:
 * the release may have failed, or the hold may be a legitimate legacy state —
 * only physical evidence decides, so the finding is classified as suspicion.
 * #524: converted orders are skipped (their pieces live at the point).
 */
export function cancelledWithOrphanCommitment(orders: Order[]): InventoryFinding[] {
  const findings: InventoryFinding[] = [];
  for (const order of orders) {
    if (order.convertedToPointId) continue; // #524: pieces live at the point
    if (effectiveOrderStatus(order) !== "cancelled") continue;
    if (!orderWillHoldPieces(order)) continue; // released, plain cancellation, or not holding
    if (order.reservationRelease) continue; // witnessed: released exactly once
    const pending = pendingDeliveryLines(order);
    const total = pending.reduce((sum, line) => sum + line.quantity, 0);
    if (total <= 0) continue; // fully consumed: no commitment left to orphan
    const moneyBacked = Boolean(
      order.installmentsReservedAt
        || (order.installments && (order.paymentsReceivedCents ?? 0) > 0),
    );
    const pendingLabel = pending
      .map((line) => `${line.quantity} de ${line.productId}${line.variantId ? `/${line.variantId}` : ""}${line.variantSizeId ? `/${line.variantSizeId}` : ""}`)
      .join("; ");
    findings.push({
      kind: "cancelled_with_orphan_commitment",
      classification: "requires_physical_evidence",
      severity: "high",
      storeId: order.storeId,
      ids: [order.id],
      expected: "Pedido cancelado sin piezas pendientes retenidas: compromiso 0 y testigo de liberación presente.",
      observed: `Cancelado${moneyBacked ? " con respaldo monetario" : ""} reteniendo ${total} pieza(s) pendiente(s) sin testigo de liberación (${pendingLabel}).`,
      evidencePath: `orders/${order.id}: reservationRelease ausente; installmentsReservedAt=${moneyBacked}; items[]/deliveries[]`,
      remediation:
        "Verificar físicamente y liberar por el mecanismo vigente: preview de sólo lectura + callable de liberación (refundCancelledOrder action releaseReservation, #883/#859). Nunca ajustar existencias a mano ni por coincidencia de nombre.",
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 2. Delivery evidence beyond the ordered quantity (#887 "renglón fantasma")
// ---------------------------------------------------------------------------

/**
 * Delivery evidence exceeding the ordered quantity per stock dimension
 * ([productId, variantId, variantSizeId]). Counted per order:
 * - explicit events (only evidence belonging to THIS order — the same
 *   orderId/storeId rule the release path applies fail-closed);
 * - plus the status-implied claim: an order whose effective status is
 *   "delivered" claims its full item quantity, so the claim per dimension is
 *   max(explicit, ordered) — never explicit + implied, which would double-count
 *   the same pieces.
 * A ghost line (a dimension the order never ordered) and repeated deliveries
 * both land here. The records alone prove the excess: verifiable anomaly.
 * Scope note: malformed lines (quantity 0/negative/fractional) and duplicate
 * event ids are NOT part of this detector.
 */
export function deliveryBeyondItems(orders: Order[]): InventoryFinding[] {
  const findings: InventoryFinding[] = [];
  for (const order of orders) {
    const ordered = new Map<string, { productId: string; quantity: number }>();
    for (const item of orderItems(order)) {
      if (!item.productId) continue;
      const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
      const current = ordered.get(key);
      if (current) current.quantity += item.quantity;
      else ordered.set(key, { productId: item.productId, quantity: item.quantity });
    }
    const explicit = new Map<string, { quantity: number; events: string[] }>();
    for (const event of order.deliveries ?? []) {
      if (event.orderId !== order.id || event.storeId !== order.storeId) continue;
      for (const deliveryLine of event.lines ?? []) {
        if (!Number.isInteger(deliveryLine.quantity) || deliveryLine.quantity <= 0 || !deliveryLine.productId) continue;
        const key = stockDimensionKey(deliveryLine.productId, deliveryLine.variantId, deliveryLine.variantSizeId);
        const current = explicit.get(key);
        if (current) {
          current.quantity += deliveryLine.quantity;
          current.events.push(event.id);
        } else {
          explicit.set(key, { quantity: deliveryLine.quantity, events: [event.id] });
        }
      }
    }
    const statusDelivered = effectiveOrderStatus(order) === "delivered";
    for (const [key, delivered] of explicit) {
      const orderedQty = ordered.get(key)?.quantity ?? 0;
      // A "delivered" status claims the full order, so the claim per dimension
      // is max(explicit, ordered) — never explicit + implied, which would
      // double-count the same pieces. The claim can only exceed the order when
      // the explicit evidence itself exceeds it.
      const claimed = statusDelivered ? Math.max(delivered.quantity, orderedQty) : delivered.quantity;
      if (claimed <= orderedQty) continue;
      const productId = ordered.get(key)?.productId ?? key.split(":")[0];
      findings.push({
        kind: "delivery_beyond_items",
        classification: "verifiable_logic_anomaly",
        severity: "high",
        storeId: order.storeId,
        ids: [order.id, productId],
        dimension: key,
        expected: `Entregar a lo sumo ${orderedQty} pieza(s) pedidas en la dimensión.`,
        observed: `Evidencia registrada de ${claimed} pieza(s) entregada(s): ${claimed - orderedQty} de más.${statusDelivered ? " El estado «delivered» implica la entrega total del pedido." : ""}`,
        evidencePath: `orders/${order.id}.deliveries[${delivered.events.join(",")}].lines[] dimensión ${key}`,
        remediation:
          "Corregir la evidencia de entrega por la vía existente (corrección de entrega #584; entrega no realizada → testigo cancelled_delivered_not_performed #883) tras verificación física. Nunca editar el historial de forma destructiva.",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 3. Negative availability / commitments without a traceable shelf
// ---------------------------------------------------------------------------

/**
 * Availability incompatibilities for tracked stock:
 * - negative_availability: a tracked shelf below zero whose deficit is NOT
 *   covered by live commitments. A deficit fully covered by commitments is the
 *   documented bajo-pedido pending state (#783 — the card already shows
 *   "Faltan N"); it produces NO finding. Anything beyond the covered deficit
 *   is provable from the records alone: pieces left the shelf that no entry
 *   granted and no live order claims (missing reception delta, mis-applied
 *   correction). físico = disponible + comprometido cannot hold for a
 *   negative shelf (physical stock is never negative) — the ordinary equality
 *   applies only to present, sellable merchandise (transit, damaged,
 *   quarantine, untracked and pending-restock stock are documented exceptions).
 * - committed_untraceable_dimension: a live commitment naming a dimension the
 *   ficha no longer has (a deleted color/combination) or a legacy line the
 *   current design cannot apply — reservation math is fail-closed there, so
 *   the hold cannot land on a sellable shelf. For the legacy no-color line on
 *   a color design, production's fail-closed trace is DEFINED and the evidence
 *   acknowledges it: a release lands on the design-level shelf (seeded at 0
 *   when never used, #124/M2) and a new take is rejected. Untraceable until
 *   identity is restored.
 *
 * "Comprometido" comes from the SAME production derivation the product card
 * uses (committedBreakdownForProduct — #463), so the diagnostic can never
 * disagree with the app. Documented modalities produce NO finding: sin-talla
 * lines on a color that sells by size (#461) and sin-seguimiento merchandise
 * (#353/#785 — production itself skips their stock writes, so a commitment
 * with no shelf is the modality, not lost identity) are omitted alike;
 * untracked stock is skipped: unknown is never zero (#353/#124 M5).
 */
export function negativeOrIncompatibleAvailability(products: Product[], orders: Order[]): InventoryFinding[] {
  const findings: InventoryFinding[] = [];
  const ordersByStore = new Map<string, Order[]>();
  for (const order of orders) {
    const list = ordersByStore.get(order.storeId);
    if (list) list.push(order);
    else ordersByStore.set(order.storeId, [order]);
  }
  for (const product of products) {
    const shelves = trackedShelves(product);
    // Live commitments per dimension, from the same derivation the card shows.
    const committedByDimension = new Map<string, number>();
    const storeOrders = ordersByStore.get(product.storeId) ?? [];
    const breakdown = committedBreakdownForProduct(storeOrders, product.storeId, product.id);
    for (const row of breakdown.rows) {
      for (const committedLine of row.lines) {
        const key = lineDimensionKey(product.id, committedLine.variantId, committedLine.variantSizeId);
        committedByDimension.set(key, (committedByDimension.get(key) ?? 0) + committedLine.quantity);
        if (shelves.has(key)) continue;
        const reason = untraceableReason(product, committedLine.variantId, committedLine.variantSizeId);
        if (!reason) continue; // documented modality (e.g. #461 sin talla)
        findings.push({
          kind: "committed_untraceable_dimension",
          classification: "untraceable_data",
          severity: "medium",
          storeId: product.storeId,
          ids: [product.id, row.orderId],
          dimension: key,
          expected: "Cada pieza comprometida apunta a un estante vigente de la ficha (color y talla existentes).",
          observed: `${committedLine.quantity} pieza(s) comprometida(s) en una dimensión sin estante: ${reason}.`,
          evidencePath: `orders/${row.orderId}.items[] (línea sin identidad de estante vigente) sobre products/${product.id}`,
          remediation:
            "Restaurar la identidad del renglón (asignar el color/talla vigente según #461) o resolver el compromiso mediante liberación autorizada con verificación física. Sin estante trazable no hay corrección de stock posible; nunca asignar por coincidencia de nombre.",
        });
      }
    }
    // Negative shelves, unexplained deficits only.
    for (const [key, available] of shelves) {
      if (available >= 0) continue;
      const deficit = -available;
      const covered = committedByDimension.get(key) ?? 0;
      if (covered >= deficit) continue; // bajo-pedido pending state (#783): normal, the card shows it
      findings.push({
        kind: "negative_availability",
        classification: "verifiable_logic_anomaly",
        severity: "high",
        storeId: product.storeId,
        ids: [product.id],
        dimension: key,
        expected: "Existencias registradas ≥ 0, o un faltante cubierto por compromisos vigentes (bajo pedido).",
        observed: `Disponible ${available} (faltan ${deficit}); compromiso vigente ${covered}; ${deficit - covered} pieza(s) de la diferencia sin compromiso que la explique.`,
        evidencePath: `${shelfPath(product, key)} (la suma de salidas registradas excede las entradas + compromiso vigente)`,
        remediation:
          "Conteo físico y corrección desde la app: registrar la recepción faltante o corregir el movimiento con evidencia (contrato #489/#859, trazado #692). Nunca ajustar por coincidencia de nombre ni ocultar la diferencia.",
      });
    }
  }
  return findings;
}

function lineDimensionKey(productId: string, variantId?: string, variantSizeId?: string): string {
  if (variantId && variantSizeId) return stockDimensionKey(productId, variantId, variantSizeId);
  if (variantId) return stockDimensionKey(productId, variantId);
  return productId;
}

/** Tracked shelves of a product keyed by stockDimensionKey. Only dimensions
 * with a RECORDED quantity appear — untracked (undefined) never reads as 0. */
function trackedShelves(product: Product): Map<string, number> {
  const shelves = new Map<string, number>();
  if (isVariantProduct(product)) {
    for (const variant of product.variants!) {
      if (variantHasSizes(variant)) {
        for (const size of variant.sizes ?? []) {
          if (typeof size.quantityOnHand === "number") {
            shelves.set(stockDimensionKey(product.id, variant.id, size.id), size.quantityOnHand);
          }
        }
      } else if (typeof variant.quantityOnHand === "number") {
        shelves.set(stockDimensionKey(product.id, variant.id), variant.quantityOnHand);
      }
    }
  } else if (typeof product.quantityOnHand === "number") {
    shelves.set(product.id, product.quantityOnHand);
  }
  return shelves;
}

/** Why a committed line has no shelf to land on — null when the dimension is a
 * documented modality rather than lost identity. */
function untraceableReason(
  product: Product,
  variantId: string | undefined,
  variantSizeId: string | undefined,
): string | null {
  const variant = variantId ? product.variants?.find((candidate) => candidate.id === variantId) : undefined;
  if (!variantId) {
    if (isVariantProduct(product)) {
      // qa-20261218-01 (menor): production fail-closes this legacy state with a
      // DEFINED trace — a release lands on the design-level shelf (seeded at 0
      // when never used, #124/M2) and a new take is rejected outright. The
      // evidence must acknowledge that destination instead of claiming no
      // shelf exists at all.
      return "renglón legado sin color sobre un diseño por colores: la producción traza la liberación al estante de diseño (products/" + product.id + ".quantityOnHand, sembrado en 0 si nunca se usó) y rechaza apartar piezas nuevas (fail-closed)";
    }
    // #353/#785 sin seguimiento: production itself skips the stock write for
    // untracked designs (applyRelativeDeltas "skipped" bucket), so a
    // commitment with no shelf is the documented modality, not lost identity —
    // the same omission criterion as the #461 sin-talla lines below. Untracked
    // stock is skipped: unknown is never zero (#124 M5).
    return null;
  }
  if (!variant) return "el color ya no existe en la ficha";
  if (variantSizeId) {
    if (!variantHasSizes(variant)) return "renglón con talla en un color que vende sin talla";
    if (!variant.sizes?.some((candidate) => candidate.id === variantSizeId)) return "la combinación color×talla ya no existe en la ficha";
    return null;
  }
  if (variantHasSizes(variant)) return null; // #461 sin talla: documented modality
  if (variantStock(variant) === null) return "color sin estante registrado (sin dato, nunca cero)";
  return null;
}

function shelfPath(product: Product, key: string): string {
  if (!isVariantProduct(product)) return `products/${product.id}.quantityOnHand`;
  const [, variantId, sizeId] = key.split(":");
  const variant = product.variants?.find((candidate) => candidate.id === variantId);
  if (!variant) return `products/${product.id}.variants`;
  if (!sizeId) return `products/${product.id}.variants[${variantId}].quantityOnHand`;
  return `products/${product.id}.variants[${variantId}].sizes[${sizeId}].quantityOnHand`;
}

// ---------------------------------------------------------------------------
// 4. Saved availability marks contradicting the recorded quantity (#489)
// ---------------------------------------------------------------------------

/**
 * The saved `availability` mark contradicting the recorded quantity — the two
 * classes accredited in #489:
 * - sold_out with a POSITIVE tracked quantity (the ficha reads "agotado"
 *   while stock exists). This MAY be a deliberate pause with stock (a current,
 *   approved rule — #489): only physical/operator evidence decides, so the
 *   finding is classified as suspicion and never cleaned automatically.
 * - low_stock with quantity ≤ 0 (the mark understates scarcity: the records
 *   prove agotado/faltan, and clients would be told "pocas").
 * The compared quantity is totalStock (the same aggregate the card shows,
 * #365). Untracked stock is skipped — a mark never contradicts an unknown
 * quantity. Other mark/quantity combinations are deliberately out of scope
 * (e.g. available with zero stock is the legacy default mark, not an
 * accredited #489 class).
 */
export function markStockContradictions(products: Product[]): InventoryFinding[] {
  const findings: InventoryFinding[] = [];
  for (const product of products) {
    const quantity = totalStock(product);
    if (quantity === null) continue; // untracked: unknown is never zero
    if (product.availability === "sold_out" && quantity > 0) {
      findings.push({
        kind: "mark_stock_contradiction",
        classification: "requires_physical_evidence",
        severity: "medium",
        storeId: product.storeId,
        ids: [product.id],
        expected: `Marca agotado sólo con existencias en cero; con ${quantity} pieza(s) registradas la ficha debería mostrarse disponible (o tratarse como pausa deliberada).`,
        observed: `availability="sold_out" guardado en el documento canónico con ${quantity} pieza(s) registradas.`,
        evidencePath: `products/${product.id}.availability vs ${quantitySourcePath(product)}`,
        remediation:
          "Puede ser pausa deliberada con stock (regla vigente #489): confirmar con la operadora antes de cualquier cambio. Republicar no elimina la marca canónica; el ajuste de la marca es manual desde la ficha, nunca automático.",
      });
    } else if (product.availability === "low_stock" && quantity <= 0) {
      findings.push({
        kind: "mark_stock_contradiction",
        classification: "verifiable_logic_anomaly",
        severity: "medium",
        storeId: product.storeId,
        ids: [product.id],
        expected: `Marca "pocas" sólo con piezas registradas; con ${quantity} la señal correcta es agotado/faltan.`,
        observed: `availability="low_stock" guardado con ${quantity} pieza(s) registradas.`,
        evidencePath: `products/${product.id}.availability vs ${quantitySourcePath(product)}`,
        remediation:
          "Actualizar la marca desde la ficha tras verificar existencias. La señal automática manda para clientas nuevas (#491), pero la marca queda en el documento canónico: no se reescribe al republicar.",
      });
    }
  }
  return findings;
}

function quantitySourcePath(product: Product): string {
  if (!isVariantProduct(product)) return "products/" + product.id + ".quantityOnHand";
  return "products/" + product.id + ".variants[].quantityOnHand/sizes[].quantityOnHand";
}

// ---------------------------------------------------------------------------
// 5. Ficha vs public projection divergence (#229/#489)
// ---------------------------------------------------------------------------

/** Minimal structural shape of a public projection doc (publicProducts doc or
 * catalog summary) — only the availability-bearing fields the detector reads. */
export type PublicAvailabilityRecord = {
  storeId: string;
  productSlug: string;
  stockSignal?: string | null;
  availability?: string | null;
  variants?: Array<{ stockSignal?: string | null }>;
};

/**
 * Availability divergence between the ficha and its public projection, plus
 * published fichas with NO public doc at all. Both sides resolve through the
 * SAME production resolver (publicAvailabilitySignal, src/lib/publicAvailability)
 * — the ficha side is the expected projection derived from the canonical
 * shelves. Comparison is only made when every input needed is present: the
 * ficha is published (slug + published status), the store type is known, and
 * the public doc exists for (storeId, productSlug). Anything else stays
 * unflagged: a comparison built on assumed inputs would fabricate facts.
 * The join is by slug (stable identity), not by name.
 *
 * On-demand stores (#489: the manual availability mark is authoritative there)
 * compare MARK against MARK: the projection stores the mark in `availability`,
 * and the shelf-derived stockSignal it also carries is rewritten identically
 * by republicación, so a "divergence" driven by that signal has no remediation
 * (the qa-20261218-01 false positive on on_demand fichas with a tracked shelf,
 * reachable via ProductForm #361). The mark-vs-quantity relation for on_demand
 * is markStockContradictions' scope — its "available with zero stock" state is
 * that detector's documented out-of-scope legacy default, and this detector
 * now agrees. The surviving on_demand divergence is a stale public MARK, which
 * republicar actually fixes; its evidence cites the mark, never the shelves.
 */
export function divergentPublicSignals(
  products: Product[],
  publicProducts: PublicAvailabilityRecord[],
  stores: Array<Pick<Store, "id" | "type">>,
): InventoryFinding[] {
  const findings: InventoryFinding[] = [];
  const storeTypeById = new Map(stores.map((store) => [store.id, store.type]));
  const publicByStoreSlug = new Map(
    publicProducts.map((record) => [`${record.storeId}::${record.productSlug}`, record] as const),
  );
  for (const product of products) {
    if (!isPubliclyVisible(product)) continue;
    const storeType = storeTypeById.get(product.storeId);
    if (!storeType) continue; // unknown store type: no comparison is invented
    const slug = product.slug as string;
    const publicRecord = publicByStoreSlug.get(`${product.storeId}::${slug}`);
    if (!publicRecord) {
      findings.push({
        kind: "public_projection_missing",
        classification: "untraceable_data",
        severity: "medium",
        storeId: product.storeId,
        ids: [product.id],
        expected: "Toda ficha publicada tiene su documento público direccionable por slug.",
        observed: `Ficha publicada (slug "${slug}") sin documento público en la tienda.`,
        evidencePath: `publicProducts: sin documento para storeId ${product.storeId} + productSlug ${slug}`,
        remediation:
          "Verificar el estado de publicación de la tienda y de la ficha, y republicar (flujo #229). Sin proyección no hay catálogo visible; no se inventa disponibilidad ni se edita el documento público a mano.",
      });
      continue;
    }
    const expected = designPublicStockSignal(product, storeType);
    const markOnly = storeType === "on_demand";
    // On-demand: strip the shelf-derived fields so the observed side resolves
    // from the stored availability mark alone — the mirror's on_demand branch
    // is mark-only, so both sides of the comparison speak the same truth.
    const observed = markOnly
      ? publicAvailabilitySignal({ ...publicRecord, stockSignal: null, variants: undefined }, storeType)
      : publicAvailabilitySignal(publicRecord, storeType);
    if (expected === observed) continue;
    findings.push({
      kind: "public_signal_divergence",
      classification: "verifiable_logic_anomaly",
      severity: "medium",
      storeId: product.storeId,
      ids: [product.id],
      expected: markOnly
        ? `Señal pública "${expected}" según la marca de disponibilidad de la ficha (en on_demand la marca manual es la verdad, #489).`
        : `Señal pública "${expected}" según los estantes de la ficha.`,
      observed: markOnly
        ? `Proyección pública resuelve "${observed}" (availability de publicProducts; la marca manda en on_demand).`
        : `Proyección pública resuelve "${observed}" (stockSignal/availability de publicProducts).`,
      evidencePath: markOnly
        ? `publicProducts/${slug} (availability) vs products/${product.id}.availability (marca de disponibilidad)`
        : `publicProducts/${slug} (stockSignal, availability, variants[].stockSignal) vs products/${product.id} (estantes)`,
      remediation:
        "Republicar la proyección desde la ficha (flujo de republicación #229). Si la divergencia persiste tras republicar con datos frescos, tratarla como excepción visible — nunca editar el documento público a mano.",
    });
  }
  return findings;
}

/** firestoreData.isPublished @ b937a4a0 (one rule for "expected public"). */
function isPubliclyVisible(product: Pick<Product, "slug" | "status" | "isPublic">): boolean {
  if (!product.slug) return false; // sin slug no hay doc público direccionable
  return product.status ? product.status === "published" : product.isPublic;
}

// --- Mirrors of the public-signal derivation -------------------------------
// src/lib cannot import the Firebase app layer (firestoreData.ts), so the
// expected signal is computed by these mirrors. They replicate
// publicStockSignal / variantPublicStockSignal / sizePublicStockSignal
// (src/app/firebase/firestoreData.ts) at SHA b937a4a0. If that derivation
// changes, these mirrors MUST change with it — the diagnostics compare
// projections, they are not a second truth for the app.

type PublicStockSignalMirror = AvailabilitySignal;

function sizePublicStockSignalMirror(qty: number | undefined, lowStockAt?: number): PublicStockSignalMirror {
  if (typeof qty !== "number") return "disponible"; // untracked ≠ zero (#124 M5)
  if (qty <= 0) return "agotado";
  if (typeof lowStockAt === "number" && qty <= lowStockAt) return "pocas";
  return "disponible";
}

function variantPublicStockSignalMirror(variant: ProductVariant): PublicStockSignalMirror {
  if (variantHasSizes(variant)) {
    if (variant.sizes!.some((s: VariantSize) => typeof s.quantityOnHand !== "number")) return "disponible";
    const sellable = variant.sizes!.filter((s: VariantSize) => (s.quantityOnHand ?? 0) > 0);
    if (!sellable.length) return "agotado";
    if (sellable.every((s: VariantSize) => sizePublicStockSignalMirror(s.quantityOnHand, variant.lowStockAt) === "pocas")) {
      return "pocas";
    }
    return "disponible";
  }
  return sizePublicStockSignalMirror(variant.quantityOnHand, variant.lowStockAt);
}

/** The signal the canonical shelves SHOULD project, per store type. */
function designPublicStockSignal(product: Product, storeType: Store["type"]): PublicStockSignalMirror {
  if (storeType === "on_demand") {
    // #489: on-demand stores decide availability with the manual mark, and the
    // public comparison resolves the mark on BOTH sides (qa-20261218-01). The
    // mark-vs-quantity relation is markStockContradictions' scope.
    if (product.availability === "sold_out") return "agotado";
    if (product.availability === "low_stock") return "pocas";
    return "disponible";
  }
  const colors = isVariantProduct(product) ? product.variants! : undefined;
  if (
    colors?.some((variant) =>
      variantHasSizes(variant)
        ? variant.sizes!.some((size) => typeof size.quantityOnHand !== "number")
        : variantStock(variant) === null,
    )
  ) {
    return "disponible"; // untracked ≠ zero
  }
  const quantity = colors
    ? colors.reduce(
        (sum, variant) =>
          sum +
          (variantHasSizes(variant)
            ? variant.sizes!.reduce((sizeSum, size) => sizeSum + Math.max(0, size.quantityOnHand ?? 0), 0)
            : Math.max(0, variantStock(variant) ?? 0)),
        0,
      )
    : product.quantityOnHand;
  if (typeof quantity !== "number") return "disponible"; // on-demand / not tracked
  if (quantity <= 0) return "agotado";
  if (typeof product.lowStockAt === "number" && quantity <= product.lowStockAt) return "pocas";
  if (colors && colors.filter((variant) => (variantStock(variant) ?? 0) > 0).every((variant) => variantPublicStockSignalMirror(variant) === "pocas")) {
    return "pocas";
  }
  return "disponible";
}

// ---------------------------------------------------------------------------
// Aggregate entry point
// ---------------------------------------------------------------------------

/**
 * Run every detector over the same loaded data. Deterministic: findings come
 * out in detector order (1–5), inputs iterated in array order. All detectors
 * are pure — the same input always yields the same findings.
 */
export function runInventoryDiagnostics(input: {
  products: Product[];
  orders: Order[];
  publicProducts?: PublicAvailabilityRecord[];
  stores?: Array<Pick<Store, "id" | "type">>;
}): InventoryFinding[] {
  return [
    ...cancelledWithOrphanCommitment(input.orders),
    ...deliveryBeyondItems(input.orders),
    ...negativeOrIncompatibleAvailability(input.products, input.orders),
    ...markStockContradictions(input.products),
    ...divergentPublicSignals(input.products, input.publicProducts ?? [], input.stores ?? []),
  ];
}
