import { useMemo, useState } from "react";
import { Button, TextField } from "../../design-system";
import { setReturnOrigin } from "../../lib/returnOrigin";
import { navigate } from "../../lib/router";
import { formatDate } from "../../lib/dates";
import { formatMoneyExact } from "../../lib/money";
import { SETTLED_SALE_CONCEPT } from "../../lib/monthlyClose";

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

const money = (cents: number) => (cents < 0 ? `−${formatMoneyExact(-cents / 100)}` : formatMoneyExact(cents / 100));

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

/** The sales figure's drilldown: by clienta, with folio, settlement date and amount per order,
 * exact subtotals, search and the way to each order. It explains the figure and nothing else. */
export function SalesBreakdown({ rows, subtitle }: { rows: SalesBreakdownRow[]; subtitle: string }) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const groups = useMemo(() => groupSales(rows), [rows]);
  const shown = groups
    .map((group) => group.rows.filter((row) => !needle
      || `${readableReference(row.reference, row.date)} ${row.concept} ${row.customerName ?? ""} ${formatDate(row.date)}`.toLowerCase().includes(needle)))
    .filter((list) => list.length > 0)
    // Subtotals and counts describe exactly what is on screen — never the clienta's unfiltered total.
    .map((list) => salesGroup(isPointCut(list[0].reference) ? POINTS : list[0].customerName || NO_CLIENT, list));
  const shownCents = shown.reduce((total, group) => total + group.totalCents, 0);
  const shownRows = shown.reduce((total, group) => total + group.rows.length, 0);
  const cuts = rows.filter((row) => isPointCut(row.reference)).length;
  const clients = groups.filter((group) => group.name !== POINTS && group.name !== NO_CLIENT).length;
  return (
    <div className="flex min-h-0 flex-col">
      <p className="text-xs text-on-surface-soft">{subtitle}</p>
      <div className="mt-3">
        <TextField label="Buscar por folio, clienta o concepto" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      <div role="region" aria-label="Ventas del periodo" tabIndex={0} className="mt-2 min-h-0 overflow-y-auto overscroll-contain">
        <div className="md:columns-2 md:gap-8 [overflow-wrap:anywhere]">
        {shown.map((group) => (
          <section key={group.key} aria-label={group.name} className="mb-4 break-inside-avoid">
            <div className="flex items-baseline justify-between gap-3 min-h-10 border-b border-rule/70">
              <h3 className="text-sm font-semibold text-on-surface">
                {group.name} <span className="font-normal text-on-surface-soft">· {group.count}</span>
              </h3>
              <span className="tnum text-sm font-semibold text-ink shrink-0">{money(group.totalCents)}</span>
            </div>
            {group.rows.map((row) => {
              const client = group.name === POINTS || group.name === NO_CLIENT ? "" : ` de ${group.name}`;
              return (
                <div key={`${row.orderId ?? row.reference}-${row.date}-${row.amountCents}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-h-10 py-1">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">{readableReference(row.reference, row.date)}</p>
                    <p className="text-xs text-on-surface-soft">
                      {saleDetail(row)}
                      {row.concept !== SETTLED_SALE_CONCEPT && !isPointCut(row.reference) && !MONTH_PRECISION.test(row.date) ? ` · ${formatDate(row.date)}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-auto">
                    <span className="tnum text-sm text-ink">{money(row.amountCents)}</span>
                    {row.orderId && (
                      <Button size="sm" variant="ghost" className="px-2!"
                        aria-label={`Ver pedido ${row.reference}${client}`}
                        onClick={() => {
                          setReturnOrigin(row.orderId!, "/productos/cierre");
                          navigate(`/pedidos/${encodeURIComponent(row.orderId!)}/ver`);
                        }}>
                        Ver pedido
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        ))}
        {shown.length === 0 && <p className="text-sm text-on-surface-soft py-3">Sin ventas con esos criterios.</p>}
      </div>
      </div>
      {/* Stays in view while the list scrolls: the exact sum of what is on screen. */}
      <div className="mt-2 pt-3 border-t border-rule">
        <div className="flex items-baseline justify-between gap-3 text-sm font-semibold">
          <span>{needle ? "Suma de los resultados" : "Suma del detalle"}</span>
          <span className="tnum text-ink">{money(shownCents)}</span>
        </div>
        {needle && <div className="flex justify-between text-sm">
          <span>Suma del detalle</span>
          <span className="tnum">{money(rows.reduce((total, row) => total + row.amountCents, 0))}</span>
        </div>}
        <p className="text-xs text-on-surface-soft mt-1">
          {needle
            ? `${shownRows} de ${rows.length} ventas mostradas.`
            : `${rows.length} ${rows.length === 1 ? "venta" : "ventas"}${clients ? ` · ${clients} ${clients === 1 ? "clienta" : "clientas"}` : ""}${cuts ? ` · ${cuts} ${cuts === 1 ? "corte" : "cortes"} de punto de venta` : ""} — cuadra con la cifra del panel.`}
        </p>
      </div>
    </div>
  );
}
