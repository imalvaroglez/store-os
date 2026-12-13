// #774 — pure model behind the point's inventory statement (extracto). Three
// blocks, each with its own declared derivation — never mixed figures:
//   • onHand: pieces the point holds today (Σ lot.left, #597 model).
//   • reserved: pieces committed by ACTIVE cortes still pending collection
//     (status "pendiente_de_cobro") — sold, so no longer in onHand.
//   • pendingSurtido: confirmed/delivered orders without collections that
//     can still be stocked to a point (the «surtido inicial» candidate pool),
//     with the pieces each still owes. Quantities only — no money (#774 kept
//     fin:F1: sin costos, sin precios).
// The statement filters every input by pointId/storeId itself so a caller
// can never leak another point's (or the central store's) merchandise.
import type { Order, PointEntry, PointOperation } from "../../types";
import { buildInventoryRows } from "./pointInventoryModel";
import { pendingDeliveries } from "../../lib/deliveries";
import { orderReference } from "../../lib/orders";

/** One quantity line of the statement, identified by its stock dimension. */
export type StatementRow = {
  key: string;
  label: string;
  quantity: number;
};

/** One order still able to hand pieces to the point. */
export type PendingSurtidoOrder = {
  orderId: string;
  reference: string;
  customerName: string | null;
  createdAt: string;
  pieces: number;
};

export type PointStatement = {
  pointId: string;
  /** ISO date (YYYY-MM-DD) the figures were cut at. */
  asOf: string;
  onHand: StatementRow[];
  reserved: StatementRow[];
  pendingSurtido: PendingSurtidoOrder[];
  onHandUnits: number;
  reservedUnits: number;
  pendingSurtidoUnits: number;
};

/**
 * Build the statement for one point. Entries/operations/orders may arrive
 * store-wide; only this point's data is read (#774 isolation).
 */
export function buildPointStatement(input: {
  pointId: string;
  storeId?: string;
  entries: PointEntry[];
  operations: PointOperation[];
  orders: Order[];
  now: string;
}): PointStatement {
  const { pointId, now } = input;
  const entries = input.entries.filter((e) => e.pointId === pointId);
  const operations = input.operations.filter((op) => op.pointId === pointId);

  const rows = buildInventoryRows(entries, operations);
  const labelByKey = new Map(rows.map((row) => [row.key, row]));
  const labelFor = (productId: string, variantId?: string, variantSizeId?: string): string =>
    labelByKey.get(`${productId}|${variantId ?? ""}${variantSizeId ? `|${variantSizeId}` : ""}`)?.label ?? "Pieza";

  const onHand: StatementRow[] = rows
    .filter((row) => row.available > 0)
    .map((row) => ({ key: row.key, label: row.label, quantity: row.available }))
    .sort((a, b) => a.label.localeCompare(b.label, "es"));

  // Reserved: ACTIVE cortes awaiting collection — their pieces left onHand
  // already, so this block NEVER adds to onHand (annulled cortes returned
  // theirs and count nowhere).
  const reservedByKey = new Map<string, StatementRow>();
  for (const corte of operations) {
    if (corte.kind !== "corte" || corte.status !== "pendiente_de_cobro") continue;
    for (const line of corte.lines ?? []) {
      const key = `${line.productId}|${line.variantId ?? ""}${line.variantSizeId ? `|${line.variantSizeId}` : ""}`;
      const current = reservedByKey.get(key);
      if (current) current.quantity += line.soldQty;
      else reservedByKey.set(key, { key, label: labelFor(line.productId, line.variantId, line.variantSizeId), quantity: line.soldQty });
    }
  }
  const reserved = [...reservedByKey.values()].sort((a, b) => a.label.localeCompare(b.label, "es"));

  // Pending surtido: same eligibility as the «surtido inicial» picker —
  // confirmed or delivered orders of this store without collections and not
  // yet converted to a point. Pieces = what the order still owes (pending
  // deliveries); a delivered-fully order contributes 0 and is omitted.
  // Store scoping is the caller's subscription (`storeId` when provided);
  // point truth (entries/operations/reserved) is filtered above.
  const pendingSurtido: PendingSurtidoOrder[] = input.orders
    .filter((order) => (input.storeId ? order.storeId === input.storeId : true))
    .filter((order) => !order.convertedToPointId)
    .filter((order) => order.orderStatus === "confirmed" || order.orderStatus === "delivered")
    .map((order) => ({
      orderId: order.id,
      reference: orderReference(order.id),
      customerName: order.customerName ?? null,
      createdAt: order.createdAt ?? "",
      pieces: pendingDeliveries(order).reduce((sum, line) => sum + line.quantity, 0),
    }))
    .filter((order) => order.pieces > 0)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    pointId,
    asOf: now.slice(0, 10),
    onHand,
    reserved,
    pendingSurtido,
    onHandUnits: onHand.reduce((sum, row) => sum + row.quantity, 0),
    reservedUnits: reserved.reduce((sum, row) => sum + row.quantity, 0),
    pendingSurtidoUnits: pendingSurtido.reduce((sum, order) => sum + order.pieces, 0),
  };
}

/** WhatsApp-ready text for the statement (#774): the administradora shares it
 * without intermediation. Same data as the screen and the PDF — one source. */
export function pointStatementWhatsAppText(statement: PointStatement, pointName: string): string {
  const lines: string[] = [];
  lines.push(`*Extracto de inventario — ${pointName}*`);
  lines.push(`Corte al ${statement.asOf}`);
  lines.push("");
  lines.push("*Existencias*");
  if (statement.onHand.length === 0) lines.push("Sin piezas vigentes");
  else for (const row of statement.onHand) lines.push(`• ${row.label} — ${row.quantity}`);
  lines.push("");
  lines.push(`*Reservadas (vendidas por cobrar): ${statement.reservedUnits}*`);
  if (statement.reserved.length === 0) lines.push("Sin piezas reservadas");
  else for (const row of statement.reserved) lines.push(`• ${row.label} — ${row.quantity}`);
  lines.push("");
  lines.push(`*Por surtir: ${statement.pendingSurtidoUnits} pieza(s) de ${statement.pendingSurtido.length} pedido(s)*`);
  if (statement.pendingSurtido.length === 0) lines.push("Sin pedidos pendientes de surtido");
  else for (const order of statement.pendingSurtido) lines.push(`• ${order.reference} — ${order.pieces} pieza(s)`);
  return lines.join("\n");
}
