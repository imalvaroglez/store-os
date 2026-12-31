import { formatDate } from "../../lib/dates";
import { SETTLED_SALE_CONCEPT } from "../../lib/monthlyClose";
import { BreakdownList, customerGroup, isPointCut, type BreakdownRow } from "./BreakdownSheet";

/** One traceable sale row of the close engine — the same rows the period's sales figure is summed from. */
export type SalesBreakdownRow = Pick<BreakdownRow,
  "date" | "reference" | "concept" | "amountCents" | "orderId" | "customerName" | "pointId" | "corteId">;

export type SalesGroup = {
  key: string;
  name: string;
  count: string;
  rows: SalesBreakdownRow[];
  totalCents: number;
};

const NO_CLIENT = "Sin clienta";
const MONTH_PRECISION = /^\d{4}-(0[1-9]|1[0-2])$/;

type GroupSummary = Pick<SalesGroup, "key" | "name" | "totalCents">;

function sortSalesGroups(a: GroupSummary, b: GroupSummary) {
  const trailing = (group: GroupSummary) => Number(group.key === "points" || group.name === NO_CLIENT);
  return trailing(a) - trailing(b) || b.totalCents - a.totalCents || a.name.localeCompare(b.name);
}

function salesCount(list: SalesBreakdownRow[]): string {
  const count = new Set(list.map(row => row.orderId ?? row.corteId ?? row.reference)).size;
  const unit = isPointCut(list[0]) ? "corte" : "pedido";
  return `${count} ${count === 1 ? unit : `${unit}s`}`;
}

export function groupSales(rows: SalesBreakdownRow[]): SalesGroup[] {
  const byGroup = new Map<string, SalesBreakdownRow[]>();
  for (const row of rows) {
    const { key } = customerGroup(row);
    byGroup.set(key, [...(byGroup.get(key) ?? []), row]);
  }
  return [...byGroup.values()].map(list => ({
    ...customerGroup(list[0]),
    rows: list.sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference)),
    totalCents: list.reduce((total, row) => total + row.amountCents, 0),
    count: salesCount(list),
  })).sort(sortSalesGroups);
}

/** What closed the sale and when, at the precision the evidence holds — never an invented day. */
export function saleDetail(row: SalesBreakdownRow): string {
  if (isPointCut(row)) return row.concept;
  if (row.concept === SETTLED_SALE_CONCEPT && MONTH_PRECISION.test(row.date)) {
    const [year, month] = row.date.split("-").map(Number);
    return `Liquidado en ${new Date(Date.UTC(year, month - 1, 1, 12)).toLocaleDateString("es-MX", { month: "long", year: "numeric", timeZone: "UTC" })}`;
  }
  return row.concept === SETTLED_SALE_CONCEPT ? `Liquidado ${formatDate(row.date)}` : row.concept;
}


/** Row detail at the precision the evidence holds, plus the date when it adds information. */
function salesRowDetail(row: SalesBreakdownRow): string {
  const base = saleDetail(row);
  const suffix = row.concept !== SETTLED_SALE_CONCEPT && !isPointCut(row) && !MONTH_PRECISION.test(row.date) ? ` · ${formatDate(row.date)}` : "";
  return base + suffix;
}

/** #864: the sales figure's drilldown, now a configuration of the ONE shared
 * breakdown pattern — grouped by clienta/corte with folio, settlement date and
 * amount per order, exact subtotals and the way to each order. It explains
 * the figure and nothing else. */
export function SalesBreakdown({ rows, subtitle, partial, query, onQueryChange }: { partial?: boolean; rows: SalesBreakdownRow[]; subtitle: string;
  /** #990: optional controlled search — the tabbed breakdown keeps one query per tab. */
  query?: string; onQueryChange?: (query: string) => void;
}) {
  const cuts = rows.filter(isPointCut).length;
  const clients = new Set(rows.filter((row) => !isPointCut(row) && row.customerName && row.customerName !== NO_CLIENT).map((row) => row.customerName)).size;
  return (
    <BreakdownList partial={partial}
      rows={rows.map((row) => ({ ...row, detail: salesRowDetail(row) }))}
      subtitle={subtitle}
      query={query} onQueryChange={onQueryChange}
      groupBy="customer"
      rowNoun="venta"
      rowNounPlural="ventas"
      listLabel="Ventas del periodo"
      verText="Ver pedido"
      verLabel={(row) => `Ver pedido ${row.reference}${row.customerName && row.customerName !== NO_CLIENT ? ` de ${row.customerName}` : ""}`}
      groupCount={salesCount}
      shownWord="mostradas"
      hideDate={(row) => row.concept === SETTLED_SALE_CONCEPT || MONTH_PRECISION.test(row.date)}
      sortGroups={sortSalesGroups}
      footerSummary={({ rows: total }) => `${total} ${total === 1 ? "venta" : "ventas"}${clients ? ` · ${clients} ${clients === 1 ? "clienta" : "clientas"}` : ""}${cuts ? ` · ${cuts} ${cuts === 1 ? "corte" : "cortes"} de punto de venta` : ""} — cuadra con la cifra del panel.`}
    />
  );
}
