// @vitest-environment jsdom
// #869: the waterfall is the SAME figures the formula rows show — signed
// components and subtotal markers, exact to the cent, with an accessible
// text summary. No second formula, no invented bars for unknown data.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResultWaterfall, waterfallSteps } from "./ResultWaterfall";

afterEach(cleanup);

const CONTRACT = {
  salesCents: 1174994,
  costCents: 501605,
  grossMarginCents: 673389,
  expensesCents: 99433,
  operatingResultCents: 573956,
};

describe("#869 — cascada del resultado", () => {
  it("los pasos siguen la fórmula: componentes con signo y subtotales marcados", () => {
    const steps = waterfallSteps(CONTRACT);
    expect(steps.map((step) => step.key)).toEqual(["sales", "costs", "margin", "expenses", "result"]);
    expect(steps.map((step) => step.role)).toEqual(["component", "component", "subtotal", "component", "subtotal"]);
    // Signs preserved: costs and expenses are negative contributions.
    expect(steps.map((step) => step.amountCents)).toEqual([1174994, -501605, 673389, -99433, 573956]);
  });

  it("resume las cifras exactas en texto accesible y muestra cada importe firmado", () => {
    render(<ResultWaterfall steps={waterfallSteps(CONTRACT)} />);
    expect(screen.getByRole("img")).toHaveAccessibleName(/Composición del resultado: Ventas \$11,749\.94, Costo −\$5,016\.05, Ganancia antes de gastos \$6,733\.89, Gastos −\$994\.33, Resultado \$5,739\.56\./);
    expect(screen.getAllByText("−$5,016.05")).toHaveLength(1);
    expect(screen.getAllByText("$5,739.56")).toHaveLength(1);
  });

  it("soporta pérdida: el resultado negativo conserva signo y barra proporcional", () => {
    const loss = waterfallSteps({ salesCents: 300000, costCents: 250000, grossMarginCents: 50000, expensesCents: 120000, operatingResultCents: -70000 });
    render(<ResultWaterfall steps={loss} />);
    expect(screen.getByRole("img")).toHaveAccessibleName(/Resultado −\$700\.00\./);
    expect(screen.getByText("−$700.00")).toBeInTheDocument();
  });

  it("cero legítimo mantiene fila visible; datos no disponibles muestran estado, no barras ficticias", () => {
    const zeros = waterfallSteps({ salesCents: 0, costCents: 0, grossMarginCents: 0, expensesCents: 0, operatingResultCents: 0 });
    render(<ResultWaterfall steps={zeros} />);
    expect(screen.getAllByText("$0.00").length).toBe(5); // a real zero stays a row
    cleanup();
    render(<ResultWaterfall steps={waterfallSteps(CONTRACT)} loading />);
    expect(screen.getByRole("img")).toHaveAccessibleName("Composición del resultado aún no disponible.");
  });
});
