import { formatMoneyExact } from "../../lib/money";

// #869: ONE compact, accessible waterfall of the figures the close screen
// already shows — ventas → costo → margen → gastos → resultado. It reads the
// SAME model values (no second formula, no extra queries): components (ventas,
// costo, gastos) carry their sign; margen and resultado are SUBTOTAL markers,
// never incomes stacked on top of each other, and cobros/anticipos never mix
// in. Pure CSS bars — no chart dependency, theme tokens only.

/** Signed, 2-decimal, es-MX — matches the formula rows' wording. */
// Math.abs: a legitimate zero never renders as −$0.00 (es-MX formats -0).
const signed = (cents: number) => (cents < 0 ? `−${formatMoneyExact(-cents / 100)}` : formatMoneyExact(Math.abs(cents) / 100));

export type WaterfallStep = {
  key: string;
  label: string;
  amountCents: number;
  /** Components add/subtract; subtotals mark where the running figure stands. */
  role: "component" | "subtotal";
};

/** The five formula steps from the close's own figures, in formula order. */
export function waterfallSteps(input: {
  salesCents: number; costCents: number; grossMarginCents: number; expensesCents: number; operatingResultCents: number;
}): WaterfallStep[] {
  return [
    { key: "sales", label: "Ventas", amountCents: input.salesCents, role: "component" },
    { key: "costs", label: "Costo", amountCents: -input.costCents, role: "component" },
    { key: "margin", label: "Ganancia antes de gastos", amountCents: input.grossMarginCents, role: "subtotal" },
    { key: "expenses", label: "Gastos", amountCents: -input.expensesCents, role: "component" },
    { key: "result", label: "Resultado", amountCents: input.operatingResultCents, role: "subtotal" },
  ];
}

export function ResultWaterfall({ steps, loading = false, showAmounts = true }: { steps: WaterfallStep[]; loading?: boolean; showAmounts?: boolean }) {
  if (loading) {
    return <div role="img" aria-label="Composición del resultado aún no disponible." className="h-16 rounded bg-surface-muted" />;
  }
  const maxAbs = Math.max(1, ...steps.map((step) => Math.abs(step.amountCents)));
  const summary = steps.map((step) => `${step.label} ${signed(step.amountCents)}`).join(", ");
  return (
    <div
      role="img"
      aria-label={`Composición del resultado: ${summary}.`}
      className="space-y-1"
    >
      {steps.map((step) => {
        const width = Math.max(1, Math.round((Math.abs(step.amountCents) / maxAbs) * 100));
        return (
          <div key={step.key} className="flex items-center gap-2">
            <span className="w-24 shrink-0 text-xs text-on-surface-soft truncate">{step.label}</span>
            <div className="flex-1 min-h-4 rounded bg-surface-muted overflow-hidden" aria-hidden="true">
              <div
                className={[
                  "h-full min-w-1 rounded",
                  step.role === "subtotal"
                    ? step.amountCents < 0 ? "bg-terracotta ring-1 ring-terracotta/60" : "bg-forest-soft ring-1 ring-forest/50"
                    : step.amountCents < 0 ? "bg-terracotta/80" : "bg-forest/70",
                ].join(" ")}
                style={{ width: `${width}%` }}
              />
            </div>
            {showAmounts ? <span className="tnum text-xs w-24 shrink-0 text-right text-on-surface-soft">{signed(step.amountCents)}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
