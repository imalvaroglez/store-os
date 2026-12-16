import { formatDate } from "../../lib/dates";
import { setReturnOrigin } from "../../lib/returnOrigin";
import { navigate } from "../../lib/router";
import { SETTLED_SALE_CONCEPT } from "../../lib/monthlyClose";
import { BreakdownList, type BreakdownRow } from "./BreakdownSheet";

/** One traceable sale row of the close engine — the same rows the period's sales figure is summed from. */
export type SalesBreakdownRow = {
  date: string;
  reference: string;
  concept: string;
  amountCents: number;
  orderId?: string;
  customerName?: string;
};

export type SalesGroup = {
  key: string;
  name: string;
  count: string;
  rows: SalesBreakdownRow[];
  totalCents: number;
};

const POINTS = "Puntos de venta";
const NO_CLIENT = "Sin clienta";
const MONTH_PRECISION = /^\d{4}-(0[1-9]|1[0-2])$/;

export const isPointCut = (reference: string) => /^corte_(?:corr_)?/i.test(reference);

/** The reference an operadora reads: a point cut by its date, an order by its canonical folio. */
export function readableReference(reference: string, date?: string): string {
  return isPointCut(reference) ? (date ? `Corte del ${formatDate(date)}` : "Corte del punto") : reference;
}

/** Sales grouped by clienta (points of sale last), largest subtotal first, each group by date. Pure:
 * every group subtotal is the exact sum of its rows and the groups sum to the sales figure. */
export function groupSales(rows: SalesBreakdownRow[]): SalesGroup[] {
  const byGroup = new Map<string, SalesBreakdownRow[]>();
  for (const row of rows) {
    const name = isPointCut(row.reference) ? POINTS : row.customerName || NO_CLIENT;
    byGroup.set(name, [...(byGroup.get(name) ?? []), row]);
  }
  const trailing = (name: string) => (name === POINTS || name === NO_CLIENT ? 1 : 0);
  return [...byGroup]
    .map(([name, list]) => salesGroup(name, list))
    .sort((a, b) => trailing(a.name) - trailing(b.name) || b.totalCents - a.totalCents || a.name.localeCompare(b.name));
}

/** One clienta's block: its rows by date, the exact subtotal of THOSE rows and how many orders they are. */
function salesGroup(name: string, list: SalesBreakdownRow[]): SalesGroup {
  const count = new Set(list.map((row) => row.orderId ?? row.reference)).size;
  const unit = name === POINTS ? "corte" : "pedido";
  return {
    key: name, name, rows: [...list].sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference)),
    totalCents: list.reduce((total, row) => total + row.amountCents, 0),
    count: `${count} ${count === 1 ? unit : `${unit}s`}`,
  };
}

/** What closed the sale and when, at the precision the evidence holds — never an invented day. */
export function saleDetail(row: SalesBreakdownRow): string {
  if (isPointCut(row.reference)) return row.concept;
  if (row.concept === SETTLED_SALE_CONCEPT && MONTH_PRECISION.test(row.date)) {
    const [year, month] = row.date.split("-").map(Number);
    return `Liquidado en ${new Date(Date.UTC(year, month - 1, 1, 12)).toLocaleDateString("es-MX", { month: "long", year: "numeric", timeZone: "UTC" })}`;
  }
  return row.concept === SETTLED_SALE_CONCEPT ? `Liquidado ${formatDate(row.date)}` : row.concept;
}


/** Row detail at the precision the evidence holds, plus the date when it adds information. */
function salesRowDetail(row: SalesBreakdownRow): string {
  const base = saleDetail(row);
  const suffix = row.concept !== SETTLED_SALE_CONCEPT && !isPointCut(row.reference) && !MONTH_PRECISION.test(row.date) ? ` · ${formatDate(row.date)}` : "";
  return base + suffix;
}

/** #864: the sales figure's drilldown, now a configuration of the ONE shared
 * breakdown pattern — grouped by clienta/corte with folio, settlement date and
 * amount per order, exact subtotals and the way to each order. It explains
 * the figure and nothing else. */
export function SalesBreakdown({ rows, subtitle, partial }: { partial?: boolean; rows: SalesBreakdownRow[]; subtitle: string }) {
  const cuts = rows.filter((row) => isPointCut(row.reference)).length;
  const clients = new Set(rows.filter((row) => !isPointCut(row.reference) && row.customerName && row.customerName !== NO_CLIENT).map((row) => row.customerName)).size;
  return (
    <BreakdownList partial={partial}
      rows={rows.map((row) => ({ ...row, detail: salesRowDetail(row) }))}
      subtitle={subtitle}
      groupBy="customer"
      rowNoun="venta"
      rowNounPlural="ventas"
      listLabel="Ventas del periodo"
      verText="Ver pedido"
      verLabel={(row) => `Ver pedido ${row.reference}${row.customerName && !isPointCut(row.reference) && row.customerName !== NO_CLIENT ? ` de ${row.customerName}` : ""}`}
      onVer={(row) => defaultOrderNavigation(row)}
      groupName={(row) => (isPointCut(row.reference) ? POINTS : row.customerName || NO_CLIENT)}
      groupCount={(list) => salesGroup(list[0] ? (isPointCut(list[0].reference) ? POINTS : list[0].customerName || NO_CLIENT) : NO_CLIENT, list).count}
      shownWord="mostradas"
      hideDate={(row) => row.concept === SETTLED_SALE_CONCEPT || isPointCut(row.reference) || MONTH_PRECISION.test(row.date)}
      sortGroups={(a, b) => (a.name === POINTS || a.name === NO_CLIENT ? 1 : 0) - (b.name === POINTS || b.name === NO_CLIENT ? 1 : 0) || b.totalCents - a.totalCents || a.name.localeCompare(b.name)}
      footerSummary={({ rows: total }) => `${total} ${total === 1 ? "venta" : "ventas"}${clients ? ` · ${clients} ${clients === 1 ? "clienta" : "clientas"}` : ""}${cuts ? ` · ${cuts} ${cuts === 1 ? "corte" : "cortes"} de punto de venta` : ""} — cuadra con la cifra del panel.`}
    />
  );
}

/** The way to each order, conserving the close as the operator's origin. */
function defaultOrderNavigation(row: BreakdownRow): void {
  if (!row.orderId) return;
  setReturnOrigin(row.orderId, "/productos/cierre");
  navigate(`/pedidos/${encodeURIComponent(row.orderId)}/ver`);
}
