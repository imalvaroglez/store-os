import { parseAmount } from "../../lib/money";
import type { Product, Purchase } from "../../types";
import { isVariantProduct } from "../../lib/variants";

/**
 * #651 — commercial cost-anomaly ALERTS (PO-approved policy, 11-dic):
 * invalid amounts and arithmetic inconsistencies BLOCK (delivered by #764);
 * commercial anomalies only ALERT without blocking, and a legitimate
 * exceptional value is preserved with a traceable reason.
 */
export type CostAnomalyKind = "above_sale_price" | "order_of_magnitude";

export type CostAnomalyWarning = {
  lineId: string;
  ticketId: string;
  kind: CostAnomalyKind;
  /** Cited in the message so the operator can judge the alert. */
  unitCost: number;
  /** Verified reference the alert compares against (never invented). */
  reference: number;
  message: string;
};

/** Reason a specific anomalous cost was accepted. Travels with the purchase. */
export type CostAnomalyConfirmation = {
  reason: string;
  at: string;
  /** Value at confirmation: editing the cost afterwards re-requires a reason. */
  unitCost: number;
  warnings: CostAnomalyKind[];
  /** Who authorized the exceptional figure (FI-F3 traceability: no faceless money). */
  by: string;
};

const historyKey = (productId?: string, variantId?: string) =>
  variantId ? `${productId ?? ""}:${variantId}` : productId ?? "";

/**
 * Maximum VERIFIED unit cost per product/variant, from received purchases
 * only. Zero costs are excluded: an unknown cost is not cheap history and
 * must never become a fabricated low reference.
 */
export function verifiedHistoricalUnitCosts(purchases: Purchase[]): Map<string, number> {
  const history = new Map<string, number>();
  for (const purchase of purchases) {
    if (purchase.status !== "received") continue;
    for (const line of purchase.lines) {
      if (!line.productId || !Number.isFinite(line.unitCost) || line.unitCost <= 0) continue;
      const key = historyKey(line.productId, line.variantId);
      const current = history.get(key);
      if (current == null || line.unitCost > current) history.set(key, line.unitCost);
    }
  }
  return history;
}

/** Lowest positive sellable price across levels (single `price` or tiers). */
function lowestSellablePrice(product?: Product, variantId?: string): number | undefined {
  if (!product) return undefined;
  let prices: Array<number | undefined> = [];
  if (variantId && isVariantProduct(product)) {
    const variant = product.variants?.find((item) => item.id === variantId);
    prices = variant?.prices ? Object.values(variant.prices) : [];
  }
  if (prices.length === 0) {
    prices = product.prices ? Object.values(product.prices) : product.price != null ? [product.price] : [];
  }
  const positive = prices.filter((value): value is number => value != null && Number.isFinite(value) && value > 0);
  return positive.length > 0 ? Math.min(...positive) : undefined;
}

/**
 * Explainable commercial-anomaly alerts for a purchase being edited.
 * Non-blocking by contract: readiness stays with #764's canonical rules.
 */
export function costAnomalyWarnings(
  purchase: Purchase,
  drafts: Record<string, string>,
  products: Product[],
  history: Map<string, number>
): CostAnomalyWarning[] {
  const warnings: CostAnomalyWarning[] = [];
  const tickets = purchase.tickets ?? [];
  const defaultTicketId = tickets[0]?.id;
  for (const line of purchase.lines) {
    const costKey = `line:${line.lineId}`;
    const raw = drafts[costKey] ?? String(line.unitCost ?? "");
    const cost = parseAmount(raw);
    // Invalid input is the blocking layer's job (#764); alerts need a number.
    if (cost == null || !Number.isFinite(cost) || cost <= 0) continue;
    const name = line.name || "Producto sin nombre";
    const ticketId = line.ticketId ?? defaultTicketId ?? "";
    const product = products.find((item) => item.id === line.productId);

    const salePrice = lowestSellablePrice(product, line.variantId);
    if (salePrice != null && cost > salePrice) {
      warnings.push({
        lineId: line.lineId ?? "",
        ticketId,
        kind: "above_sale_price",
        unitCost: cost,
        reference: salePrice,
        message: `${name}: el costo unitario (${cost.toLocaleString("es-MX")}) supera el precio de venta más bajo (${salePrice.toLocaleString("es-MX")}). Confirma el valor y el motivo si es correcto.`,
      });
    }

    const reference = line.productId
      ? history.get(historyKey(line.productId, line.variantId)) ?? (line.variantId ? undefined : history.get(line.productId ?? ""))
      : undefined;
    if (reference != null && reference > 0 && cost >= reference * 10) {
      warnings.push({
        lineId: line.lineId ?? "",
        ticketId,
        kind: "order_of_magnitude",
        unitCost: cost,
        reference,
        message: `${name}: el costo unitario (${cost.toLocaleString("es-MX")}) está a una orden de magnitud (10×) o más por encima del costo histórico máximo verificado (${reference.toLocaleString("es-MX")}). Confirma el valor y el motivo si es correcto.`,
      });
    }
  }
  return warnings;
}

/**
 * Warnings still needing an explicit reason: a stored confirmation only
 * covers the exact cost and anomaly kinds it was given.
 */
export function unconfirmedAnomalyWarnings(
  purchase: Purchase,
  drafts: Record<string, string>,
  products: Product[],
  history: Map<string, number>
): CostAnomalyWarning[] {
  const confirmations = purchase.costAnomalyConfirmations ?? {};
  return costAnomalyWarnings(purchase, drafts, products, history).filter((warning) => {
    const confirmation = confirmations[warning.lineId];
    if (!confirmation) return true;
    const kinds = new Set(confirmation.warnings);
    return confirmation.unitCost !== warning.unitCost || !kinds.has(warning.kind);
  });
}
