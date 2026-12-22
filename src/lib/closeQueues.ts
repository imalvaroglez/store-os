import type { Customer, Order } from "../types";
import type { MonthlyCloseCoverage } from "./monthlyClose";

// #457 — the review QUEUE behind the dashboard's three pending rows. Derived
// from the SAME coverage the close computes: no second source of truth, no
// invented dates/costs, no "0 affect this month" without evidence.

export type QueueStatus = "pendiente" | "revisado" | "clasificado_fuera_de_alcance";

export type QueueRow = {
  orderId: string;
  /** Payment id when the row is a specific cobro (stable React keys). */
  paymentId?: string;
  reference: string;
  customerName: string;
  concept: string;
  lineId?: string;
  settlementPending?: boolean;
  productName?: string;
  quantity?: number;
  amountCents?: number;
  status: QueueStatus;
  /** Unknown until evidence says otherwise — never a false zero. */
  affectsMonth: "desconocido" | "si" | "no";
  linkPath: string;
};

export type Queue = {
  total: number;
  /** Rows whose period attribution is UNKNOWN (not "proven outside"). */
  mesDesconocido: number;
  atribuidosAlMes: number;
  rows: QueueRow[];
};

export type QueueInputs = {
  storeId: string;
  month: { year: number; month: number };
  coverage: MonthlyCloseCoverage;
  orders: Order[];
  customers: Customer[];
};

function nameOf(customers: Customer[], customerId: string | undefined): string {
  return customers.find((c) => c.id === customerId)?.name ?? "Sin clienta";
}

/** Older coverage rows may carry invalid counts without an explicit issue. */
export function cutGapReason(gap: MonthlyCloseCoverage["pointCortesWithoutCost"][number]) {
  if (gap.issue) return gap.issue;
  if (!Number.isSafeInteger(gap.pendingUnits) || gap.pendingUnits < 0) return "pendingUnits";
  return gap.pendingUnits === 0 ? "amount" : "pieces";
}

/** Pure derivation of the three review queues from close coverage. */
export function pendingQueues(inputs: QueueInputs): {
  pedidosSinFecha: Queue;
  cobrosSinFecha: Queue;
  sinCosto: Queue;
  evidenciaPendiente: Queue;
  cortesSinCosto: Queue;
} {
  const { coverage, orders, customers } = inputs;
  const byId = new Map(orders.map((o) => [o.id, o]));

  // Defensive store isolation: coverage is already store-scoped upstream, but
  // a foreign order handed here can never feed the queue.
  const inStore = (orderId: string) => {
    const order = byId.get(orderId);
    return !order || order.storeId === inputs.storeId;
  };

  const pedidos: QueueRow[] = coverage.deliveredWithoutDate.filter((entry) => inStore(entry.orderId)).map((entry) => {
    const order = byId.get(entry.orderId);
    // #629 (PO 30-nov): the promised date is an ESTIMATED reference — labeled
    // as such, never presented as the verified effective date (which stays
    // unknown until real evidence lands).
    const concept = typeof order?.promisedDate === "string" && order.promisedDate
      ? `Entregado legado · fecha efectiva desconocida · referencia estimada: fecha prometida ${order.promisedDate}`
      : "Entregado legado · fecha efectiva desconocida · sin referencia estimada";
    return {
      orderId: entry.orderId,
      reference: entry.reference,
      customerName: nameOf(customers, order?.customerId),
      concept,
      status: "pendiente" as const,
      affectsMonth: "desconocido" as const,
      linkPath: `/pedidos/${entry.orderId}/ver`,
    };
  });

  const cobros: QueueRow[] = coverage.unconfirmedCollections.filter((entry) => inStore(entry.orderId)).map((entry) => ({
    orderId: entry.orderId,
    paymentId: entry.paymentId,
    reference: entry.reference,
    customerName: nameOf(customers, byId.get(entry.orderId)?.customerId),
    concept: entry.paymentId === "anticipo_sin_recibo" && !entry.convertedOrder ? "Anticipo histórico sin recibo · requiere evidencia de liquidación, no una fecha comercial" : entry.convertedOrder
      ? "Anticipo heredado pendiente de conciliación · pedido convertido"
      : "Cobro sin fecha verificable («Fecha por confirmar»)",
    amountCents: entry.amountCents,
    status: "pendiente" as const,
    affectsMonth: "desconocido" as const,
    // #457 r2: DEEP link — never force re-searching a folio the row shows.
    linkPath: `/pedidos/${entry.orderId}/ver`,
  }));

  const costos: QueueRow[] = coverage.linesWithoutCost.filter((entry) => inStore(entry.orderId)).map((entry) => ({
    orderId: entry.orderId,
    reference: entry.reference,
    customerName: nameOf(customers, byId.get(entry.orderId)?.customerId),
    concept: entry.unclassified
      ? "Sin ficha · falta evidencia del concepto y de quién asumió el importe. No se asigna un costo de mercancía."
      : "Vendido sin costo conocido — el costo no se inventa",
    lineId: entry.lineId,
    productName: entry.productName,
    quantity: entry.quantity,
    status: "pendiente" as const,
    affectsMonth: "desconocido" as const,
    linkPath: `/pedidos/${encodeURIComponent(entry.orderId)}/ver`,
  }));

  // #633 B3 (devolución Testing 13-dic): the impediment buttons for
  // unreadable evidence, delivered-without-line pieces and point cuts without
  // cost must open sheets WITH rows — never an empty queue derived from
  // another coverage.
  const ilegibles: QueueRow[] = coverage.unreadableData.filter((entry) => inStore(entry.orderId)).map((entry) => ({
    orderId: entry.orderId,
    reference: entry.reference,
    customerName: nameOf(customers, byId.get(entry.orderId)?.customerId),
    concept: entry.unresolvedLegacyCents ? "Liquidación sin fecha comprobada · importe heredado sin acreditar. La fecha comercial no acredita el cobro." : entry.reason,
    settlementPending: entry.reason === "Liquidación histórica pendiente de acreditar",
    amountCents: entry.unresolvedLegacyCents ?? entry.shippingChargeCents,
    status: "pendiente" as const,
    affectsMonth: entry.shippingChargeCents !== undefined ? "si" as const : "desconocido" as const,
    // #880: an exception without a known origin (orderId vacío) has NO deep
    // link — an empty path keeps the UI from offering a broken `/pedidos//ver`.
    linkPath: entry.orderId ? `/pedidos/${entry.orderId}/ver` : "",
  }));
  const sinLinea: QueueRow[] = coverage.deliveredWithoutLine.filter((entry) => inStore(entry.orderId)).map((entry) => ({
    orderId: entry.orderId,
    reference: entry.reference,
    customerName: nameOf(customers, byId.get(entry.orderId)?.customerId),
    concept: "Pieza entregada que ya no está en el pedido — la evidencia de entrega se conserva",
    quantity: entry.quantity,
    status: "pendiente" as const,
    affectsMonth: "desconocido" as const,
    linkPath: `/pedidos/${entry.orderId}/ver`,
  }));
  const cortesSinCosto: QueueRow[] = coverage.pointCortesWithoutCost.map((corte) => {
    const reason = cutGapReason(corte);
    const units = corte.pendingUnits;
    // Name the exact unreadable figure: a derived contradiction is its own
    // cause, distinct from a base amount the engine rejected.
    const amountLabel = corte.field === "netCents" ? "neto no verificable"
      : corte.field === "resultCents" ? "resultado no verificable" : "importe no verificable";
    const description = {
      effectiveDate: "fecha efectiva ausente o ilegible · periodo por determinar",
      pendingUnits: "cantidad ilegible",
      amount: amountLabel,
      pieces: `${units} ${units === 1 ? "pieza" : "piezas"} sin costo conocido`,
    }[reason];
    return {
      orderId: corte.corteId,
      reference: corte.corteId,
      customerName: corte.pointName ?? "Punto de venta",
      concept: `Corte de punto de venta · ${description}`,
      quantity: reason === "pieces" ? units : undefined,
      status: "pendiente",
      affectsMonth: reason === "effectiveDate" ? "desconocido" : "si",
      linkPath: corte.pointId ? `/ventas/puntos/${encodeURIComponent(corte.pointId)}?corte=${encodeURIComponent(corte.corteId)}` : "/ventas/puntos",
    };
  });
  // Mixed exceptions count rows, never add an exception to a piece count.
  const cutPieces = cortesSinCosto.reduce((sum, row) => sum + (row.quantity ?? NaN), 0);

  // #457 r2: "sin costo" counts PIECES (what the dashboard row shows), not
  // lines — one number, one meaning across surfaces.
  const sinCostoTotal = costos.reduce((sum, row) => sum + (row.quantity ?? 1), 0);
  const queue = (rows: QueueRow[], total = rows.length): Queue => ({
    total,
    mesDesconocido: rows.filter((r) => r.affectsMonth === "desconocido").length,
    atribuidosAlMes: rows.filter((r) => r.affectsMonth === "si").length,
    rows,
  });

  return {
    pedidosSinFecha: queue(pedidos),
    cobrosSinFecha: queue(cobros),
    sinCosto: queue(costos, sinCostoTotal),
    evidenciaPendiente: queue([...ilegibles, ...sinLinea]),
    cortesSinCosto: queue(cortesSinCosto, Number.isSafeInteger(cutPieces) ? cutPieces : cortesSinCosto.length),
  };
}
