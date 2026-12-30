import { useEffect, useMemo, useRef, useState } from "react";
import { Button, FilterBar, Sheet } from "../../design-system";
import { formatMoneyExact } from "../../lib/money";
import {
  buildCostGroups, COST_CHANNEL_LABELS, filterCostRows, resolveCostRows,
  type CostChannel, type CostGroupMode, type CostOrderMeta, type CostRowLike, type CostSortKey,
  type ResolvedCostRow,
} from "../../lib/costBreakdown";
import { loadCostPanelState, saveCostPanelState } from "./costBreakdownRestore";

// #987 — the cost drilldown: the canonical contribution rows regrouped by
// product, order or channel, with a weighted historical average per product.
// Presentation only — it never recomputes a figure; without filters the group
// sums add back EXACTLY the canonical total, cent for cent.

const money = (cents: number) => (cents < 0 ? `−${formatMoneyExact(-cents / 100)}` : formatMoneyExact(cents / 100));

const MODE_LABELS: Record<CostGroupMode, string> = {
  product: "Por producto",
  order: "Por pedido",
  channel: "Por canal",
};

const SORT_LABELS: Record<CostSortKey, string> = {
  amount: "Mayor costo",
  units: "Más unidades",
  date: "Más reciente",
};

const SORTS_BY_MODE: Record<CostGroupMode, CostSortKey[]> = {
  product: ["amount", "units"],
  order: ["amount", "date"],
  channel: ["amount"],
};

export type CostSourceActions = {
  verLabel?: (row: ResolvedCostRow) => string;
  onVer?: (row: ResolvedCostRow) => void;
};

type PanelProps = {
  restoreKey: string;
  rows: CostRowLike[];
  orders: CostOrderMeta[];
  period: string;
  concept?: string;
  partial?: boolean;
  sourceActions?: CostSourceActions;
};

export function CostBreakdownPanel({ restoreKey, rows, orders, period, concept, partial, sourceActions }: PanelProps) {
  const saved = loadCostPanelState(restoreKey);
  const [mode, setMode] = useState<CostGroupMode>(saved.mode as CostGroupMode);
  const [query, setQuery] = useState(saved.query);
  const [channel, setChannel] = useState(saved.channel);
  const [sort, setSort] = useState<CostSortKey>(saved.sort as CostSortKey);
  const [expanded, setExpanded] = useState<string[]>(saved.expanded ? saved.expanded.split("\n") : []);
  const [groupLimit, setGroupLimit] = useState(30);
  const [rowLimits, setRowLimits] = useState<Record<string, number>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopRef = useRef(saved.scrollTop);

  useEffect(() => {
    saveCostPanelState(restoreKey, { mode, query, channel, sort, expanded: expanded.join("\n") });
  }, [restoreKey, mode, query, channel, sort, expanded]);
  useEffect(() => () => { saveCostPanelState(restoreKey, { scrollTop: scrollTopRef.current }); }, [restoreKey]);
  // Returning from «Ver detalle»: land the saved panel scroll once, after the
  // list has rendered (same double-rAF contract as listRestore).
  useEffect(() => {
    if (scrollTopRef.current <= 0 || !scrollRef.current) return;
    const target = scrollTopRef.current;
    scrollTopRef.current = 0;
    const land = () => { if (scrollRef.current) scrollRef.current.scrollTop = target; };
    requestAnimationFrame(() => requestAnimationFrame(land));
  }, [restoreKey]);

  const resolved = useMemo(() => resolveCostRows(rows, orders), [rows, orders]);
  const filtered = useMemo(() => filterCostRows(resolved, { query, channel: channel as CostChannel | "all" }), [resolved, query, channel]);
  const groups = useMemo(() => buildCostGroups(filtered, mode, sort), [filtered, mode, sort]);
  const chipCounts = useMemo(() => ({
    product: buildCostGroups(resolved, "product", "amount").length,
    order: buildCostGroups(resolved, "order", "amount").length,
    channel: buildCostGroups(resolved, "channel", "amount").length,
  }), [resolved]);

  const filteredTotal = filtered.reduce((sum, row) => sum + row.amountCents, 0);
  const filteredUnits = filtered.reduce((sum, row) => sum + (row.units ?? 0), 0);
  const detailTotal = rows.reduce((sum, row) => sum + row.amountCents, 0);
  const searching = !!query.trim() || channel !== "all";

  const visibleGroups = groups.slice(0, groupLimit);
  const toggleGroup = (id: string) => {
    setExpanded((current) => current.includes(id) ? current.filter(entry => entry !== id) : [...current, id]);
  };

  const onScroll = () => { scrollTopRef.current = scrollRef.current?.scrollTop ?? 0; };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="text-xs text-on-surface-soft shrink-0">{concept ? `${concept} · ` : ""}{period} · hora Centro de México</p>
      <FilterBar
        chips={{ value: mode, onChange: (value) => setMode(value as CostGroupMode), options: (Object.keys(MODE_LABELS) as CostGroupMode[]).map(key => ({ value: key, label: MODE_LABELS[key], count: chipCounts[key] })) }}
        controls={[
          { kind: "search", label: "Buscar por producto, folio, clienta o concepto", value: query, onChange: setQuery },
          ...(mode !== "channel" ? [{ kind: "select" as const, label: "Canal", value: channel, onChange: setChannel, options: [{ value: "all", label: "Todos los canales" }, ...(Object.entries(COST_CHANNEL_LABELS) as Array<[CostChannel, string]>).map(([value, label]) => ({ value, label }))] }] : []),
          { kind: "select", label: "Ordenar por", value: sort, onChange: (value) => setSort(value as CostSortKey), options: SORTS_BY_MODE[mode].map(key => ({ value: key, label: SORT_LABELS[key] })) },
        ]}
      />
      <div role="region" aria-label="Desglose de costo" ref={scrollRef} onScroll={onScroll}
        className="mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="[overflow-wrap:anywhere]">
          {visibleGroups.map((group) => {
            const isOpen = expanded.includes(group.id);
            const rowLimit = rowLimits[group.id] ?? 100;
            return (
              <details key={group.id} open={isOpen} onToggle={(event) => { if (event.currentTarget.open !== isOpen) toggleGroup(group.id); }}
                className="mb-2 rounded-lg border border-edge bg-surface">
                <summary className="min-h-12 flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-base font-semibold text-ink focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-terracotta">
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-on-surface [overflow-wrap:anywhere]">{group.title}</span>
                    {group.subtitle && <span className="block text-xs font-normal text-on-surface-soft">{group.subtitle}</span>}
                  </span>
                  <span className="text-right shrink-0">
                    {mode === "product" && (
                      <span className="block text-xs font-normal text-on-surface-soft">
                        {group.unitsTotal !== null ? `${group.unitsTotal} ${group.unitsTotal === 1 ? "pza" : "pzas"}` : "—"}
                        {" · prom. "}
                        <span className="tnum">{group.avgUnitCostCents !== null ? money(group.avgUnitCostCents) : "—"}</span>
                      </span>
                    )}
                    <span className="tnum block text-sm text-ink">{money(group.totalCents)}</span>
                  </span>
                </summary>
                <div className="px-3 pb-2">
                  {group.rows.slice(0, rowLimit).map((row, index) => <CostRowLine key={`${row.reference}-${row.date}-${index}`} row={row} sourceActions={sourceActions} />)}
                  {group.rows.length > rowLimit && (
                    <Button size="sm" variant="ghost" className="w-full" onClick={() => setRowLimits(current => ({ ...current, [group.id]: rowLimit + 100 }))}>
                      Mostrar más ({group.rows.length - rowLimit} restantes)
                    </Button>
                  )}
                </div>
              </details>
            );
          })}
          {groups.length > groupLimit && (
            <Button size="sm" variant="ghost" className="w-full" onClick={() => setGroupLimit(current => current + 30)}>
              Mostrar más grupos ({groups.length - groupLimit} restantes)
            </Button>
          )}
          {groups.length === 0 && rows.length > 0 && (
            <p className="text-sm text-on-surface-soft py-3">Sin contribuciones con esos criterios.</p>
          )}
          {rows.length === 0 && (
            <p className="text-sm text-on-surface-soft py-3">Sin renglones de costo en este periodo.</p>
          )}
        </div>
      </div>
      <div className="mt-2 pt-3 border-t border-rule shrink-0">
        {searching && (
          <div aria-live="polite" className="flex justify-between text-sm">
            <span>Subtotal filtrado</span>
            <span className="tnum">{money(filteredTotal)}</span>
          </div>
        )}
        <div className="flex items-baseline justify-between gap-3 text-sm font-semibold">
          <span>{partial ? "Suma parcial" : "Suma del detalle"}</span>
          <span className="tnum text-ink">{partial && !rows.length ? "Pendiente" : money(detailTotal)}</span>
        </div>
        <p className="text-xs text-on-surface-soft mt-1">
          {partial ? "Falta evidencia. El importe del periodo sigue pendiente."
            : searching
              ? `${filtered.length} de ${rows.length} contribuciones · ${filteredUnits} ${filteredUnits === 1 ? "unidad" : "unidades"} en el filtro — limpia la búsqueda para ver el total del periodo.`
              : `${rows.length} ${rows.length === 1 ? "contribución" : "contribuciones"} · ${filteredUnits} unidades acreditadas — cuadra con la cifra del panel.`}
        </p>
      </div>
    </div>
  );
}

function CostRowLine({ row, sourceActions }: { row: ResolvedCostRow; sourceActions?: CostSourceActions }) {
  const isOrderRow = !!row.orderId && !row.cut && !row.pointId && !row.corteId;
  const isCutRow = !!row.cut;
  const details = [
    row.units !== null ? `${row.units} ${row.units === 1 ? "pza" : "pzas"}` : row.isReversal ? "devolución" : undefined,
    row.concept,
    row.customerName,
  ].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-h-10 py-1 border-b border-rule/60">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{isCutRow ? row.concept : row.orderFolio ?? row.reference}</p>
        <p className="text-xs text-on-surface-soft">{isCutRow ? undefined : details}</p>
      </div>
      <div className="flex items-center gap-2 shrink-0 ml-auto">
        <span className="tnum text-sm text-ink">{money(row.amountCents)}</span>
        {isOrderRow && (
          <Button size="sm" variant="ghost" className="px-2! min-h-10 text-sm!"
            aria-label={sourceActions?.verLabel ? sourceActions.verLabel(row) : `Ver pedido ${row.orderFolio ?? row.reference}`}
            onClick={() => sourceActions?.onVer?.(row)}>
            Ver
          </Button>
        )}
        {isCutRow && (
          <Button size="sm" variant="ghost" className="px-2! min-h-10 text-sm!"
            aria-label={sourceActions?.verLabel ? sourceActions.verLabel(row) : `Ver corte · ${row.concept}`}
            onClick={() => sourceActions?.onVer?.(row)}>
            Ver corte
          </Button>
        )}
      </div>
    </div>
  );
}

export function CostBreakdownSheet({
  open, onClose, title, restoreKey, rows, orders, period, concept, partial, sourceActions,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
} & PanelProps) {
  return (
    <Sheet open={open} onClose={onClose} title={title} className="flex flex-col overflow-hidden! md:max-w-[42rem]!" contentClassName="flex min-h-0 flex-col w-full">
      <CostBreakdownPanel restoreKey={restoreKey} rows={rows} orders={orders} period={period} concept={concept} partial={partial} sourceActions={sourceActions} />
    </Sheet>
  );
}
