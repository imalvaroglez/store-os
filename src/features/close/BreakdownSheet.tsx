import { useMemo, useState } from "react";
import { Button, Sheet, TextField } from "../../design-system";
import { navigate } from "../../lib/router";
import { setReturnOrigin } from "../../lib/returnOrigin";
import { formatDate } from "../../lib/dates";
import { formatMoneyExact } from "../../lib/money";
import { orderReference } from "../../lib/orders";
import { expenseFolios } from "../../lib/expenseFilters";

/** #864: one traceable row of ANY figure's drilldown — the same shape the
 * close engine already produces for sales, costs, expenses and collections. */
export type BreakdownRow = {
  date: string;
  reference: string;
  concept: string;
  amountCents: number;
  orderId?: string;
  pointId?: string;
  corteId?: string;
  customerName?: string;
  productName?: string;
  kind?: string;
  /** Secondary progressive detail (defaults to concept + clienta). */
  detail?: string;
  /** #980: origin identity of a loose expense — drilldown to the exact record. */
  expenseId?: string;
  /** #980: canonical folio shown SECONDARY when the concept leads the row. */
  folio?: string;
  /** #980: origin document date, shown when recognition differs (#456 r3). */
  sourceDate?: string;
  /** #980: commercial deduction vs cash outlay — the Gastos grouping. */
  expenseClass?: "commission" | "writeOff" | "operating";
};

/** A row's secondary line — what the evidence holds, never an invented day. */
function rowDetail(row: BreakdownRow): string {
  if (row.detail) return row.detail;
  if (row.folio) {
    const origin = row.sourceDate && row.sourceDate !== row.date ? ` · registrada el ${rowDate(row.sourceDate)}` : "";
    return `folio ${row.folio}${origin}`;
  }
  return row.customerName ? `${row.concept} · ${row.customerName}` : row.concept;
}

/** The date at the precision the evidence holds: a YYYY-MM adjustment reads
 * as its month, never as an invented day. */
const MONTH_ONLY = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
function rowDate(date: string): string {
  if (MONTH_ONLY.test(date)) {
    const [year, month] = date.split("-").map(Number);
    return `${MONTH_NAMES[month - 1]} de ${year}`;
  }
  return formatDate(date);
}

type Source = Pick<BreakdownRow, "reference" | "orderId" | "pointId" | "corteId" | "folio">;

export function isPointCut(row: Source): boolean {
  // Explicit cut identity wins even when a view adapter reuses orderId to
  // enable the row action (#911) — an order never carries corteId/pointId.
  return !!row.corteId?.trim() || !!row.pointId?.trim()
    || (!row.orderId && /^corte_/i.test(row.reference));
}

export function customerGroup(row: BreakdownRow) {
  if (isPointCut(row)) return { key: "points", name: "Puntos de venta" };
  const name = row.customerName || "Sin clienta";
  return { key: `customer:${name}`, name };
}

// The live source may already carry the label from point history. Never
// infer a confirmation time or history position from the effective date.
function hasPointLabel(row: Source): boolean {
  return !!row.corteId?.trim() && row.reference !== row.corteId && !!row.reference.trim() && !/^corte_/i.test(row.reference);
}

function readableReference(row: Source & { concept?: string; date?: string }): string {
  if (!isPointCut(row)) {
    // #980: a loose expense's human concept leads; the folio stays secondary.
    return row.folio && row.concept ? row.concept : row.reference;
  }
  if (hasPointLabel(row)) return row.reference;
  const label = row.date ? `Corte del ${rowDate(row.date)}` : "Corte del punto";
  return row.corteId?.trim() ? `${label} · #${orderReference(row.corteId)}` : label;
}

function cutPath(row: BreakdownRow) {
  if (row.orderId || !row.pointId?.trim() || !row.corteId?.trim()) return;
  return `/ventas/puntos/${encodeURIComponent(row.pointId)}?corte=${encodeURIComponent(row.corteId)}`;
}

const money = (cents: number) => (cents < 0 ? `−${formatMoneyExact(-cents / 100)}` : formatMoneyExact(cents / 100));

const KIND_LABELS: Record<string, string> = { sale: "Ventas", cost: "Costos", expense: "Gastos", collection: "Cobros" };

// #980: Gastos separates commercial deductions from cash outlays — the
// signed sum never changes, only the reading of what each row means.
const EXPENSE_CLASS_LABELS: Record<string, string> = {
  operating: "Gastos de caja",
  commission: "Comisiones comerciales retenidas",
  writeOff: "Pérdida por bajas",
};
const EXPENSE_CLASS_ORDER = ["operating", "commission", "writeOff", "otros"];

export type BreakdownFooterStats = {
  rows: number;
  shown: number;
  excluded: number;
};

type BreakdownGroup = { key: string; name: string; totalCents: number };

export type BreakdownListProps = {
  partial?: boolean;
  summaryGroups?: readonly {group:string;label:string;count:number;totalCents:number}[];
  rows: BreakdownRow[];
  /** Group by clienta/corte, kind, or expense nature when it adds value; flat otherwise. */
  groupBy?: "none" | "customer" | "kind" | "expenseClass";
  /** #456 r2: composite sheets (ganancia/resultado) offer a kind filter. */
  kindFilter?: boolean;
  /** Money that STAYS OUT of the total, each with its explicit cause. */
  excluded?: Array<{ reference: string; orderId?: string; amountCents: number; cause: string }>;
  rowNoun?: string;
  rowNounPlural?: string;
  /** The row action's visible text — «Ver» everywhere by default. */
  verText?: string;
  /** The row action's accessible label; defaults to `${verText} ${reference}`. */
  verLabel?: (row: BreakdownRow) => string;
  /** Overrides the default navigate (p. ej. to conserve the return origin). */
  onVer?: (row: BreakdownRow) => void;
  /** Stable, comprehensible group order (largest subtotal first by default). */
  sortGroups?: (a: BreakdownGroup, b: BreakdownGroup) => number;
  /** Each group's count caption (p. ej. «2 pedidos»). */
  groupCount?: (rows: BreakdownRow[]) => string;
  /** The unfiltered footer summary; defaults to the shared wording. */
  footerSummary?: (stats: BreakdownFooterStats) => string;
  /** The filtered-count wording; «mostrados» by default, «mostradas» for ventas. */
  shownWord?: string;
  /** Accessible name of the scrollable list region. */
  listLabel?: string;
  /** Rows whose detail line already carries the date (p. ej. ventas liquidadas). */
  hideDate?: (row: BreakdownRow) => boolean;
  /** The lead line under a title the caller already owns. */
  subtitle?: string;
  /** #990: optional controlled search — the tabbed breakdown keeps one query
   * per tab, so the list may be driven from outside. */
  query?: string;
  onQueryChange?: (query: string) => void;
  /** #990: optional controlled kind filter (only with kindFilter). */
  kind?: string;
  onKindChange?: (kind: string) => void;
};

/** #864: the ONE drilldown pattern for every financial figure of the close —
 * semantic title, period, shared search, pertinent filters, grouped or flat
 * traceable rows, and a stable footer whose filtered subtotal is always shown
 * NEXT TO the figure's original total. Pure presentation: it never recomputes
 * a figure, and an empty/error state is never a $0. */
export function BreakdownList({
  summaryGroups, partial, rows, groupBy = "none", kindFilter = false,
  excluded, rowNoun = "movimiento", rowNounPlural = "movimientos",
  verText = "Ver", verLabel, onVer, sortGroups, groupCount, footerSummary, shownWord = "mostrados", listLabel, subtitle, hideDate,
  query: queryProp, onQueryChange, kind: kindProp, onKindChange,
}: BreakdownListProps) {
  const [innerQuery, setInnerQuery] = useState("");
  const [visible, setVisible] = useState(50);
  const [innerKind, setInnerKind] = useState<string>("todos");
  const query = queryProp ?? innerQuery;
  const setQuery = (value: string) => { setInnerQuery(value); onQueryChange?.(value); };
  const kind = kindProp ?? innerKind;
  const setKind = (value: string) => { setInnerKind(value); onKindChange?.(value); };

  // #980 r2: two loose expenses sharing a 6-character folio prefix display an
  // extended folio so the reference stays unambiguous — presentation only,
  // the engine rows and their sealed fingerprint stay untouched.
  const displayRows = useMemo(() => {
    const ids = rows.map((row) => row.expenseId).filter((id): id is string => !!id);
    if (ids.length === 0) return rows;
    const folios = expenseFolios(ids);
    return rows.map((row) => (row.expenseId && row.folio && folios[row.expenseId] !== row.folio ? { ...row, folio: folios[row.expenseId] } : row));
  }, [rows]);

  // #980: rows read by EFFECTIVE date, descending — recognition order, with a
  // stable tiebreak (same input order). Presentation only: the canonical
  // computation and its sealed snapshots stay untouched.
  const sortedRows = useMemo(() => [...displayRows].sort((a, b) => b.date.localeCompare(a.date)), [displayRows]);

  const matches = (row: BreakdownRow) => {
    if (kindFilter && kind !== "todos" && row.kind !== kind) return false;
    if (!query.trim()) return true;
    const needle = query.trim().toLowerCase();
    return `${readableReference(row)} ${row.concept} ${row.customerName ?? ""} ${row.productName ?? ""} ${row.folio ?? ""} ${row.date}`.toLowerCase().includes(needle);
  };
  const filtered = sortedRows.filter(matches);
  const totalCents = sortedRows.reduce((total, row) => total + row.amountCents, 0);
  const shownCents = filtered.reduce((total, row) => total + row.amountCents, 0);

  const groups = useMemo(() => {
    if (groupBy === "none") return [{ key: "all", name: "", rows: filtered, totalCents: shownCents }];
    const byGroup = new Map<string, BreakdownGroup & { rows: BreakdownRow[] }>();
    for (const row of filtered) {
      const identity = groupBy === "kind" ? { key: KIND_LABELS[row.kind ?? ""] ?? "Otros", name: KIND_LABELS[row.kind ?? ""] ?? "Otros" }
        : groupBy === "expenseClass" ? { key: row.expenseClass ?? "otros", name: EXPENSE_CLASS_LABELS[row.expenseClass ?? ""] ?? "Otros gastos" }
        : customerGroup(row);
      const group = byGroup.get(identity.key) ?? { ...identity, rows: [], totalCents: 0 };
      group.rows.push(row);
      group.totalCents += row.amountCents;
      byGroup.set(identity.key, group);
    }
    return [...byGroup.values()]
      .sort(sortGroups ?? (groupBy === "expenseClass"
        ? (a, b) => EXPENSE_CLASS_ORDER.indexOf(a.key) - EXPENSE_CLASS_ORDER.indexOf(b.key)
        : (a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name)));
  }, [filtered, groupBy, sortGroups, shownCents]);

  const searching = !!query.trim() || (kindFilter && kind !== "todos");
  const stats: BreakdownFooterStats = { rows: rows.length, shown: filtered.length, excluded: excluded?.length ?? 0 };
  const cutAction = (row: BreakdownRow) => {
    const path = cutPath(row);
    return path && (
      <Button size="sm" variant="ghost" className="px-2! min-h-10 text-sm!"
        aria-label={`Ver corte · ${readableReference(row)} · ${row.concept}`}
        // #880: opened from the close, the ficha's «Volver» (history.back) returns here.
        onClick={() => navigate(path, { fromPointList: true })}>
        Ver corte
      </Button>
    );
  };
  // #980: a loose expense drills to its EXACT record — the month travels in
  // the query so the Gastos screen inherits the close's period. When a proof
  // moved the recognition, the record LIVES under its document month, so
  // that is the month the query carries.
  const expenseAction = (row: BreakdownRow) => {
    if (!row.expenseId) return null;
    const drillMonth = (row.sourceDate ?? row.date).slice(0, 7);
    return (
      <Button size="sm" variant="ghost" className="px-2! min-h-10 text-sm!"
        aria-label={`Ver gasto · ${row.concept}`}
        onClick={() => navigate(`/productos/gastos?mes=${encodeURIComponent(drillMonth)}&gasto=${encodeURIComponent(row.expenseId!)}`)}>
        Ver gasto
      </Button>
    );
  };
  const defaultVer = (row: BreakdownRow) => {
    setReturnOrigin(row.orderId!, "/productos/cierre");
    navigate(`/pedidos/${encodeURIComponent(row.orderId!)}/ver`);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {subtitle && <p className="text-xs text-on-surface-soft shrink-0">{subtitle}</p>}
      <div className="mt-3 grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 shrink-0">
        <TextField label="Buscar por folio, clienta o concepto" value={query} onChange={(event) => setQuery(event.target.value)} />
        {kindFilter && (
          <div className="flex items-end gap-1">
            {["todos", "sale", "cost", "expense"].map((option) => (
              <Button key={option} size="sm" variant={kind === option ? "secondary" : "ghost"} aria-pressed={kind === option} onClick={() => setKind(option)}>
                {option === "todos" ? "Todo" : KIND_LABELS[option]}
              </Button>
            ))}
          </div>
        )}
      </div>
      <div role="region" aria-label={listLabel ?? "Movimientos"} tabIndex={0} className="mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {!searching && summaryGroups?.map(group => (
          <div key={group.group} className="flex justify-between gap-3 py-1 text-sm">
            <span>{group.label} ({group.count})</span>
            <span className="tnum">{money(group.totalCents)}</span>
          </div>
        ))}
        <div className="[overflow-wrap:anywhere]">
          {groups.map((group) => (
            <section key={group.key} aria-label={group.name || undefined} className={group.name ? "mb-4 break-inside-avoid" : "mb-3"}>
              {group.name && (
                <div className="flex items-baseline justify-between gap-3 min-h-10 border-b border-rule/70">
                  <h3 className="text-sm font-semibold text-on-surface">
                    {group.name}{" "}{groupCount ? <span className="font-normal text-on-surface-soft">· {groupCount(group.rows)}</span> : null}
                  </h3>
                  <span className="tnum text-sm font-semibold text-ink shrink-0">{money(group.totalCents)}</span>
                </div>
              )}
              {group.rows.slice(0, groupBy === "none" ? visible : group.rows.length).map((row, index) => (
                <div key={`${row.reference}-${row.date}-${index}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-h-10 py-1 border-b border-rule/60">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">{readableReference(row)}</p>
                    <p className="text-xs text-on-surface-soft">{(isPointCut(row) ? !hasPointLabel(row) : hideDate?.(row)) ? null : <><span className="tnum">{rowDate(row.date)}</span>{" · "}</>}{rowDetail(row)}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-auto">
                    {/* Signed tabular amount — a $0 row stays visible evidence. */}
                    <span className="tnum text-sm text-ink">{money(row.amountCents)}</span>
                    {row.orderId ? (
                      <Button size="sm" variant="ghost" className="px-2! min-h-10 text-sm!"
                        aria-label={verLabel ? verLabel(row) : `Ver pedido ${row.reference}`}
                        onClick={() => (onVer ? onVer(row) : defaultVer(row))}>
                        {verText}
                      </Button>
                    ) : cutAction(row) || expenseAction(row)}
                  </div>
                </div>
              ))}
            </section>
          ))}
          {groupBy === "none" && filtered.length > visible && (
            <Button size="sm" variant="ghost" className="w-full" onClick={() => setVisible((v) => v + 100)}>
              Mostrar más ({filtered.length - visible} restantes)
            </Button>
          )}
          {filtered.length === 0 && (
            <p className="text-sm text-on-surface-soft py-3">Sin {rowNounPlural} con esos criterios.</p>
          )}
        </div>
      </div>
      {/* Stable footer: the filtered subtotal is always shown NEXT TO the
          figure's original total — never a replacement for it. */}
      <div className="mt-2 pt-3 border-t border-rule shrink-0">
        {searching && (
          <div aria-live="polite" className="flex justify-between text-sm">
            <span>Subtotal filtrado</span>
            <span className="tnum">{money(shownCents)}</span>
          </div>
        )}
        <div className="flex items-baseline justify-between gap-3 text-sm font-semibold">
          <span>{partial ? "Suma parcial" : "Suma del detalle"}</span>
          <span className="tnum text-ink">{partial && !rows.length ? "Pendiente" : money(totalCents)}</span>
        </div>
        <p className="text-xs text-on-surface-soft mt-1">
          {partial ? "Falta evidencia. El importe del periodo sigue pendiente." : searching
            ? `${filtered.length} de ${rows.length} ${rowNounPlural} ${shownWord} — limpia la búsqueda para ver el total del periodo.`
            : footerSummary
              ? footerSummary(stats)
              : `${rows.length} ${rows.length === 1 ? rowNoun : rowNounPlural} incluidos`
                + (excluded && excluded.length > 0 ? ` · ${excluded.length} por verificar` : "")
                + " — cuadra con la cifra del panel."}
        </p>
        {excluded && excluded.length > 0 && (
          <div className="mt-2">
            <p className="text-xs font-semibold text-on-surface">Fuera del total</p>
            {excluded.map((entry, index) => (
              <p key={index} className="text-xs text-on-surface-soft">
                {readableReference(entry)} · {money(entry.amountCents)} — {entry.cause}
              </p>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** #864: the same pattern inside its own Sheet — title, concept and period
 * lead every figure's drilldown identically. */
export function BreakdownSheet({
  open, onClose, title, concept, period, ...list
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  concept: string;
  period: string;
} & BreakdownListProps) {
  return (
    <Sheet open={open} onClose={onClose} title={title} className="flex flex-col overflow-hidden! md:max-w-[35rem]!" contentClassName="flex min-h-0 flex-col w-full">
      <BreakdownList subtitle={`${concept} · ${period} · hora Centro de México`} {...list} />
    </Sheet>
  );
}
