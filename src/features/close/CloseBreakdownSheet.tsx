import { useState, type ReactNode } from "react";
import { Sheet, TabList } from "../../design-system";
import { BreakdownList } from "./BreakdownSheet";
import { CostBreakdownPanel, type CostSourceActions } from "./CostBreakdownSheet";
import { loadCostPanelState, saveCostPanelState } from "./costBreakdownRestore";
import { groupSales, saleDetail, SalesBreakdown } from "./SalesBreakdown";
import type { BreakdownRow } from "./BreakdownSheet";
import type { CostOrderMeta } from "../../lib/costBreakdown";

// #990 — ONE drilldown modal for the close's formula figures: the shell the
// operating result already owned, now with a tab per figure. Tabs follow the
// formula's own order and always speak the chart's words (ventas reconocidas,
// costo de venta, margen bruto, gastos operativos, resultado operativo).
// Each tab renders its figure's existing breakdown untouched; the active tab
// (plus every tab's own search) survives «Ver detalle» round trips. Pure
// presentation — no figure is ever recomputed here.

export const CLOSE_BREAKDOWN_TABS = ["sales", "costs", "margin", "expenses", "result"] as const;
export type CloseBreakdownTab = (typeof CLOSE_BREAKDOWN_TABS)[number];

const TAB_ITEMS: { value: CloseBreakdownTab; label: string; title: string }[] = [
  { value: "sales", label: "Ventas", title: "Ventas reconocidas" },
  { value: "costs", label: "Costo", title: "Costo de venta" },
  { value: "margin", label: "Margen", title: "Margen bruto" },
  { value: "expenses", label: "Gastos", title: "Gastos operativos" },
  { value: "result", label: "Resultado", title: "Resultado operativo" },
];

const CONCEPTS: Record<Exclude<CloseBreakdownTab, "sales" | "costs">, string> = {
  margin: "Ventas reconocidas − costo de venta, antes de gastos operativos",
  expenses: "Gastos operativos del mes · las comisiones retenidas reducen el resultado, no la caja",
  result: "Ventas reconocidas − costo de venta − gastos operativos",
};

export type ListSourceActions = {
  hideDate?: (row: BreakdownRow) => boolean;
  verLabel?: (row: BreakdownRow) => string;
  onVer: (row: BreakdownRow) => void;
};

export function CloseBreakdownSheet({
  open, onClose, tab, onTabChange, restoreKey, period,
  salesRows, salesSubtitle, salesHideDate, salesCuts, salesClients, salesPending,
  costRows, costOrders, costConcept, costPending, costSourceActions,
  expenseRows, expensesPending, marginPending, formulaIncomplete,
  sourceActions,
}: {
  open: boolean;
  onClose: () => void;
  tab: CloseBreakdownTab;
  onTabChange: (tab: CloseBreakdownTab) => void;
  restoreKey: string;
  period: string;
  salesRows: BreakdownRow[];
  salesSubtitle: string;
  salesHideDate?: (row: BreakdownRow) => boolean;
  salesCuts: number;
  salesClients: number;
  salesPending: boolean;
  costRows: BreakdownRow[];
  costOrders: CostOrderMeta[];
  costConcept?: string;
  costPending: boolean;
  costSourceActions?: CostSourceActions;
  expenseRows: BreakdownRow[];
  expensesPending: boolean;
  marginPending: boolean;
  formulaIncomplete: boolean;
  sourceActions: ListSourceActions;
}) {
  const [listByTab, setListByTab] = useState(() => loadCostPanelState(restoreKey).listState);
  const active = TAB_ITEMS.find((item) => item.value === tab) ?? TAB_ITEMS[0];
  const pendingByTab: Record<CloseBreakdownTab, boolean> = {
    sales: salesPending, costs: costPending, margin: marginPending, expenses: expensesPending, result: formulaIncomplete,
  };
  const list = listByTab[active.value] ?? { query: "", kind: "todos" };
  const setList = (patch: Partial<{ query: string; kind: string }>) => {
    const next = { ...listByTab, [active.value]: { ...list, ...patch } };
    setListByTab(next);
    saveCostPanelState(restoreKey, { listState: next });
  };
  const withList = { query: list.query, onQueryChange: (query: string) => setList({ query }), kind: list.kind, onKindChange: (kind: string) => setList({ kind }) };

  const buildSales = (): ReactNode => salesCuts > 0 ? (
    <BreakdownList {...sourceActions} partial={salesPending} subtitle={salesSubtitle} {...withList}
      rows={salesRows.map((row) => ({ ...row, detail: saleDetail(row) }))}
      groupBy="customer" groupCount={(rows) => groupSales(rows)[0].count}
      sortGroups={(a, b) => Number(["Puntos de venta", "Sin clienta"].includes(a.name)) -
        Number(["Puntos de venta", "Sin clienta"].includes(b.name)) || b.totalCents - a.totalCents || a.name.localeCompare(b.name)}
      hideDate={(row) => !!salesHideDate?.(row) || saleDetail(row) !== row.concept || row.date.length === 7}
      footerSummary={({ rows }) => `${rows} ${rows === 1 ? "venta" : "ventas"}` +
        (salesClients ? ` · ${salesClients} ${salesClients === 1 ? "clienta" : "clientas"}` : "") +
        ` · ${salesCuts} ${salesCuts === 1 ? "corte" : "cortes"} de punto de venta — cuadra con la cifra del panel.`}
      rowNoun="venta" rowNounPlural="ventas" shownWord="mostradas" listLabel="Ventas del periodo" />
  ) : (
    <SalesBreakdown partial={salesPending} rows={salesRows} subtitle={salesSubtitle} query={list.query} onQueryChange={(query) => setList({ query })} />
  );

  const buildCosts = (): ReactNode => (
    <CostBreakdownPanel restoreKey={restoreKey} rows={costRows} orders={costOrders}
      period={period} concept={costConcept} partial={costPending} sourceActions={costSourceActions} />
  );

  const buildComposite = (rows: BreakdownRow[], partial: boolean, concept: string): ReactNode => (
    <BreakdownList partial={partial} subtitle={`${concept} · ${period} · hora Centro de México`} {...withList}
      rows={rows} {...sourceActions} kindFilter groupBy="kind"
      rowNoun="movimiento" rowNounPlural="movimientos" />
  );

  const buildExpenses = (): ReactNode => (
    <BreakdownList partial={expensesPending} subtitle={`${CONCEPTS.expenses} · ${period} · hora Centro de México`} {...withList}
      rows={expenseRows} {...sourceActions} groupBy="expenseClass"
      groupCount={(rows) => `${rows.length} ${rows.length === 1 ? "renglón" : "renglones"}`}
      rowNoun="gasto" rowNounPlural="gastos" />
  );

  const content = () => {
    switch (active.value) {
      case "sales": return buildSales();
      case "costs": return buildCosts();
      case "margin": return buildComposite([...salesRows, ...costRows], marginPending, CONCEPTS.margin);
      case "expenses": return buildExpenses();
      case "result": return buildComposite([...salesRows, ...costRows, ...expenseRows], formulaIncomplete, CONCEPTS.result);
    }
  };

  return (
    <Sheet open={open} onClose={onClose}
      title={`${active.title}${pendingByTab[active.value] ? " · Incompleto" : ""}`}
      className="flex flex-col overflow-hidden! md:max-w-[42rem]!" contentClassName="flex min-h-0 flex-col w-full">
      <TabList id="close-breakdown" label="Desgloses del cierre" value={active.value} appearance="underline"
        items={TAB_ITEMS.map(({ value, label }) => ({ value, label }))}
        onChange={(value) => onTabChange(value as CloseBreakdownTab)} />
      <div id="close-breakdown-panel" role="tabpanel" aria-labelledby={`close-breakdown-tab-${active.value}`} className="flex min-h-0 flex-1 flex-col pt-3">
        {content()}
      </div>
    </Sheet>
  );
}
