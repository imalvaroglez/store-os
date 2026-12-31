import type { Order, OrderDelivery, OrderDeliveryLine, OrderItem } from "../types";
import { orderItems } from "./orders";
import { deliveredByDimension, stockDimensionKey } from "./inventory";

export { deliveredByDimension };

// #333: delivery-evidence math — pure derivations over the append-only
// `deliveries` ledger. The reservation already took the pieces when the order
// was confirmed; delivery events move quantities from "pending" to
// "delivered" WITHOUT touching stock or money again. Unit-tested in
// deliveries.test.ts.

export type PendingDeliveryLine = {
  key: string;
  productId: string;
  variantId?: string;
  /** #461: the exact talla of the pending pieces when the color sells by
   * size — two tallas of one color are two separate pending lines. */
  variantSizeId?: string;
  quantity: number;
};

/** Ordered pieces per stock dimension, with each dimension's identity (the
 * reservation's own base). Custom free-text lines carry no productId and no
 * stock dimension — delivery evidence tracks product lines; a custom-only
 * order keeps the plain one-tap Entregar (legacy status advance). */
function orderedDimensions(order: Order): Map<string, PendingDeliveryLine> {
  const ordered = new Map<string, PendingDeliveryLine>();
  for (const item of orderItems(order)) {
    if (!item.productId) continue;
    // #461: the dimension is the exact combination — a talla of a color
    // never merges with a sibling talla (the same key the reservation uses).
    const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
    const current = ordered.get(key);
    if (current) current.quantity += item.quantity;
    else
      ordered.set(key, {
        key,
        productId: item.productId,
        ...(item.variantId ? { variantId: item.variantId } : {}),
        ...(item.variantSizeId ? { variantSizeId: item.variantSizeId } : {}),
        quantity: item.quantity,
      });
  }
  return ordered;
}

/** Pieces still NOT handed to the clienta: current order items minus what the
 * events already delivered (never negative). The delivery UI validates
 * against THIS — an event may never deliver more than its pending. */
export function pendingDeliveries(order: Order): PendingDeliveryLine[] {
  const delivered = deliveredByDimension(order);
  const pending: PendingDeliveryLine[] = [];
  for (const [key, line] of orderedDimensions(order)) {
    const remaining = line.quantity - (delivered.get(key) ?? 0);
    if (remaining > 0) pending.push({ ...line, quantity: remaining });
  }
  return pending;
}

/** Total pieces still pending across dimensions. */
export function pendingDeliveryPieces(order: Order): number {
  return pendingDeliveries(order).reduce((sum, line) => sum + line.quantity, 0);
}

/** An order reads as fully delivered only when EVERY tracked (product) piece
 * has its delivery evidence. Custom free-text lines and empty orders never
 * read as delivered here — they keep the plain status advance. */
export function orderFullyDelivered(order: Order): boolean {
  if (pendingDeliveries(order).length > 0) return false;
  // At least one tracked dimension with all its pieces covered.
  return (order.deliveries ?? []).some((event) => event.lines.length > 0)
    && pendingDeliveries(order).length === 0
    && orderItems(order).some((item) => item.productId);
}

/** Validate a candidate event against the CURRENT pending: every line must
 * name a pending dimension and stay within it (partial deliveries welcome,
 * over-delivery denied). Returns an error message or null when valid. */
export function deliveryValidationError(order: Order, event: Pick<OrderDelivery, "lines">): string | null {
  if (event.lines.length === 0) return "Registra al menos una pieza entregada.";
  const pending = new Map(pendingDeliveries(order).map((line) => [line.key, line.quantity]));
  const requested = new Map<string, number>();
  for (const line of event.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) return "Las cantidades entregadas deben ser piezas enteras mayores a cero.";
    const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
    if (!pending.has(key)) return "Esa pieza ya está entregada por completo o no pertenece al pedido.";
    requested.set(key, (requested.get(key) ?? 0) + line.quantity);
  }
  for (const [key, quantity] of requested) {
    if (quantity > (pending.get(key) ?? 0)) return "No puedes entregar más piezas de las que siguen pendientes.";
  }
  return null;
}

/** The financial close historically resolves delivery lines by product and variant. */
export function deliveryValuationItem(
  items: OrderItem[],
  line: Pick<OrderDeliveryLine, "productId" | "variantId">
): OrderItem | undefined {
  const key = stockDimensionKey(line.productId, line.variantId);
  return items.find((item) => stockDimensionKey(item.productId ?? "", item.variantId) === key);
}

/** #584: the save was rejected because a line with delivered pieces would be
 * rewritten — the editor shows THIS message; the capture and the delivery
 * evidence stay intact. */
export class DeliveryEvidenceError extends Error {}

/**
 * #584: delivered pieces are delivery EVIDENCE — the append-only ledger names
 * what the clienta actually received. An edit that removes the line, swaps
 * the piece, or drops the quantity below the delivered count strands that
 * evidence (orphan deliveries that `pendingDeliveries` then ignores, so the
 * order could "read" delivered without backing). Derives the constraint from
 * the SAVED doc (the truth), dimension by dimension — splitting a dimension
 * across lines keeps its backing as long as the TOTAL stays ≥ delivered.
 * Returns the operator-facing error, or null when every delivered piece
 * keeps its line.
 */
export function deliveryEvidenceError(
  previous: Pick<Order, "items" | "deliveries"> | undefined,
  nextItems: OrderItem[]
): string | null {
  if (!previous) return null;
  const delivered = deliveredByDimension(previous as Order);
  if (delivered.size === 0) return null;
  const savedItems = orderItems(previous);
  const savedDimensions = new Set(
    savedItems.flatMap((item) =>
      item.productId ? [stockDimensionKey(item.productId, item.variantId, item.variantSizeId)] : []
    )
  );
  const orderedNext = new Map<string, number>();
  for (const item of nextItems) {
    if (!item.productId) continue;
    const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
    orderedNext.set(key, (orderedNext.get(key) ?? 0) + item.quantity);
  }
  for (const [key, quantity] of delivered) {
    // Legacy drift (evidence without a resolvable saved line) has nothing to
    // protect — same criterion as the incident guard.
    if (!savedDimensions.has(key)) continue;
    if ((orderedNext.get(key) ?? 0) >= quantity) continue;
    const line = savedItems.find(
      (item) => item.productId && stockDimensionKey(item.productId, item.variantId, item.variantSizeId) === key
    );
    if (line && !line.variantSizeId) {
      const sameVariant = (item: OrderItem) => item.productId === line.productId && item.variantId === line.variantId;
      const nextUnSizedQuantity = nextItems
        .filter((item) => sameVariant(item) && !item.variantSizeId)
        .reduce((total, item) => total + item.quantity, 0);
      const assigningSize = nextItems.some((item) => sameVariant(item) && Boolean(item.variantSizeId));
      if (assigningSize && nextUnSizedQuantity < quantity) {
        return "Este pedido tiene una entrega registrada sin talla. Para asignar la talla, ajusta la existencia de esa talla desde la ficha del producto; el pedido conserva su registro de entrega.";
      }
    }
    const where = `${line?.productName ?? "La pieza"}${line?.variantColor ? ` · ${line.variantColor}` : ""}${line?.variantSize ? ` · talla ${line.variantSize}` : ""}`;
    return `«${where}» ya tiene ${quantity} ${quantity === 1 ? "pieza entregada" : "piezas entregadas"}: no se puede quitar la línea ni bajar la cantidad por debajo de lo entregado, porque la entrega quedaría sin respaldo. Si esas piezas no se entregaron, registra la diferencia desde la incidencia del pedido.`;
  }
  // Preserve the exact COST inputs read by the close (the quantity guard above
  // cannot detect recosting or reordering same-product lines). #914: the SALE
  // PRICE may now be corrected — delivered or paid orders get their price
  // fixed through the signed, append-only `priceCorrections` trail, with the
  // sealed-period barrier enforced by the saving transaction (this pure
  // function cannot read closes). #915: the COST of a delivered line is
  // likewise corrigible, but only through the signed, append-only
  // `costCorrections` trail with its mandatory motive — the saving
  // transaction derives from/to from the fresh doc, enforces the sealed-period
  // barrier and appends the evidence; this guard steps aside for it (a bare
  // cost edit without the motive still fails in the transaction).
  return null;
}

/**
 * #915: delivered lines whose ACQUISITION COST this edit would recost — the
 * inputs the saving transaction needs to (a) refuse the change when a
 * delivery event of the line sits in a month with an authorized close
 * (legacy, unsealed events value the close with the line's CURRENT cost, so
 * recosting would rewrite a sealed period) and (b) append one signed
 * `costCorrections` entry per recosted line. Resolution mirrors
 * `deliveredPriceChanges` and the close's own valuation, so a correction and
 * the close can never disagree about which line's cost moved. Each change
 * carries the DISTINCT "YYYY-MM" periods of the delivery events that value
 * the recosted line (the sealed-period barrier's read list).
 */
export function deliveredCostChanges(
  previous: Pick<Order, "items" | "deliveries"> | undefined,
  nextItems: OrderItem[]
): Array<{ before: OrderItem; after: OrderItem; periods: string[] }> {
  if (!previous) return [];
  const savedItems = orderItems(previous);
  const changes: Array<{ before: OrderItem; after: OrderItem; periods: string[] }> = [];
  const byKey = new Map<string, { before: OrderItem; after: OrderItem; periods: Set<string> }>();
  for (const event of previous.deliveries ?? []) {
    for (const line of event.lines) {
      const before = deliveryValuationItem(savedItems, line);
      const after = deliveryValuationItem(nextItems, line);
      if (!before || !after) continue;
      if ((before.cost ?? 0) === (after.cost ?? 0)) continue;
      // One entry per recosted saved line, never one per delivery event.
      const key = `${before.productId ?? ""}:${before.variantId ?? ""}:${before.lineId ?? ""}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.periods.add(event.deliveredAt.slice(0, 7));
        continue;
      }
      byKey.set(key, { before, after, periods: new Set([event.deliveredAt.slice(0, 7)]) });
    }
  }
  for (const { before, after, periods } of byKey.values()) {
    changes.push({ before, after, periods: Array.from(periods) });
  }
  return changes;
}

/**
 * #914: delivered lines whose SALE PRICE this edit would reprice — the inputs
 * the saving transaction needs to (a) refuse the change when the delivery's
 * month already has an authorized close and (b) append one signed
 * `priceCorrections` entry per repriced line. Resolution mirrors the close's
 * own valuation (`deliveryValuationItem`: product + variant), so a correction
 * and the close can never disagree about which line's price moved. Each
 * change carries the DISTINCT "YYYY-MM" periods of the delivery events that
 * value the repriced line (the sealed-period barrier's read list).
 */
export function deliveredPriceChanges(
  previous: Pick<Order, "items" | "deliveries"> | undefined,
  nextItems: OrderItem[]
): Array<{ before: OrderItem; after: OrderItem; periods: string[] }> {
  if (!previous) return [];
  const savedItems = orderItems(previous);
  const changes: Array<{ before: OrderItem; after: OrderItem; periods: string[] }> = [];
  const byKey = new Map<string, { before: OrderItem; after: OrderItem; periods: Set<string> }>();
  for (const event of previous.deliveries ?? []) {
    for (const line of event.lines) {
      const before = deliveryValuationItem(savedItems, line);
      const after = deliveryValuationItem(nextItems, line);
      if (!before || !after) continue;
      if (before.unitPrice === after.unitPrice) continue;
      // One entry per repriced saved line, never one per delivery event.
      const key = `${before.productId ?? ""}:${before.variantId ?? ""}:${before.lineId ?? ""}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.periods.add(event.deliveredAt.slice(0, 7));
        continue;
      }
      byKey.set(key, { before, after, periods: new Set([event.deliveredAt.slice(0, 7)]) });
    }
  }
  for (const { before, after, periods } of byKey.values()) {
    changes.push({ before, after, periods: Array.from(periods) });
  }
  return changes;
}

/**
 * #915: partially delivered dimensions this edit would CLOSE — the operator
 * removed the pending remainder (ordered pieces drop to exactly the delivered
 * count; the evidence guard already rejects anything below). The inputs the
 * saving transaction needs to (a) refuse the closure when a delivery event of
 * the dimension sits in a month with an authorized close and (b) append one
 * signed `lineClosures` entry per closed dimension. Resolution is
 * DIMENSION-keyed (product+variant+size aggregated across saved lines, the
 * same base `deliveryEvidenceError` judges), so a closure and the evidence
 * guard can never disagree about what the edit does to delivered pieces.
 * Each change carries the DISTINCT "YYYY-MM" periods of the dimension's
 * delivery events (the sealed-period barrier's read list). Lines with no
 * delivery evidence are ordinary removals — never a closure.
 */
export function closedDeliveredLines(
  previous: Pick<Order, "items" | "deliveries"> | undefined,
  nextItems: OrderItem[]
): Array<{ before: OrderItem; after: OrderItem; delivered: number; removedQuantity: number; periods: string[] }> {
  if (!previous) return [];
  const delivered = deliveredByDimension(previous as Order);
  if (delivered.size === 0) return [];
  const savedItems = orderItems(previous);
  const savedDimensions = new Set(
    savedItems.flatMap((item) =>
      item.productId ? [stockDimensionKey(item.productId, item.variantId, item.variantSizeId)] : []
    )
  );
  const beforeOrdered = new Map<string, number>();
  for (const item of savedItems) {
    if (!item.productId) continue;
    const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
    beforeOrdered.set(key, (beforeOrdered.get(key) ?? 0) + item.quantity);
  }
  const afterOrdered = new Map<string, number>();
  for (const item of nextItems) {
    if (!item.productId) continue;
    const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
    afterOrdered.set(key, (afterOrdered.get(key) ?? 0) + item.quantity);
  }
  const periods = new Map<string, Set<string>>();
  for (const event of previous.deliveries ?? []) {
    for (const line of event.lines) {
      const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
      if (!delivered.has(key)) continue;
      const existing = periods.get(key);
      if (existing) existing.add(event.deliveredAt.slice(0, 7));
      else periods.set(key, new Set([event.deliveredAt.slice(0, 7)]));
    }
  }
  const closures: Array<{ before: OrderItem; after: OrderItem; delivered: number; removedQuantity: number; periods: string[] }> = [];
  for (const [key, deliveredQuantity] of delivered) {
    // Legacy drift (evidence without a resolvable saved line) has nothing to
    // close — same criterion as the evidence guard.
    if (!savedDimensions.has(key)) continue;
    const before = savedItems.find(
      (item) => item.productId && stockDimensionKey(item.productId, item.variantId, item.variantSizeId) === key
    );
    const after = nextItems.find(
      (item) => item.productId && stockDimensionKey(item.productId, item.variantId, item.variantSizeId) === key
    );
    if (!before || !after) continue;
    if ((beforeOrdered.get(key) ?? 0) > deliveredQuantity && (afterOrdered.get(key) ?? 0) === deliveredQuantity) {
      closures.push({
        before,
        after,
        delivered: deliveredQuantity,
        removedQuantity: (beforeOrdered.get(key) ?? 0) - deliveredQuantity,
        periods: Array.from(periods.get(key) ?? []),
      });
    }
  }
  return closures;
}

/** The effective delivery date of record for a fully delivered order: the
 * date of the event that completed it (the last one that left nothing
 * pending). Old orders without evidence → undefined ("Fecha de entrega por
 * confirmar" wherever the monthly close needs the fact). */
export function effectiveDeliveryDate(order: Order): string | undefined {
  if (!orderFullyDelivered(order)) return undefined;
  // The order was physically complete the day its LAST piece reached the
  // clienta: the MAX effective date across events. (Replaying by recordedAt
  // returned the completing CAPTURE's date — wrong when a late capture hides
  // an earlier physical delivery; review P2.)
  const events = order.deliveries ?? [];
  if (events.length === 0) return undefined;
  return events.reduce((max, event) => (event.deliveredAt > max ? event.deliveredAt : max), events[0].deliveredAt);
}
