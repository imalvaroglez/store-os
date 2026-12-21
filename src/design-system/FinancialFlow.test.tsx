// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FinancialFlow } from "./FinancialFlow";

afterEach(cleanup);

const values = {
  salesCents: 1174994,
  costCents: 501605,
  grossMarginCents: 673389,
  expensesCents: 99433,
  operatingResultCents: 573956,
};
it("conserves cents on both axes and opens the five original details", () => {
  const open = vi.fn();
  const { container } = render(
    <FinancialFlow
      totals={values}
      onOpen={open}
      channels={[
        { label: "Pedidos", totalCents: 921000 },
        { label: "Puntos de venta", totalCents: 253994 },
      ]}
    />,
  );
  expect(screen.getByText(/Puntos de venta · \$2,539.94/)).toBeTruthy();
  for (const text of ["$11,749.94", "−$5,016.05", "$6,733.89", "−$994.33", "$5,739.56"])
    fireEvent.click(screen.getByText(text));
  expect(open.mock.calls.flat()).toEqual(["sales", "costs", "margin", "expenses", "result"]);
  expect(screen.getByText("48.85%")).toBeTruthy();
  for (const axis of ["width", "height"]) {
    const ends = container.querySelectorAll("g > rect[data-axis=" + axis + "]");
    expect(ends.length).toBe(4);
    [673389, 501605, 573956, 99433].forEach((c, i) =>
      expect(Number(ends[i].getAttribute(axis))).toBe((c / 1174994) * 160),
    );
  }
});
it("never draws phantom zeros, unsupported channels or live links on sealed data", () => {
  const { container } = render(
    <FinancialFlow
      totals={{ ...values, expensesCents: 0, operatingResultCents: 673389 }}
      channels={[{ label: "Canal incorrecto", totalCents: 1 }]}
    />,
  );
  expect(container.querySelectorAll("g > rect[data-axis=width]")).toHaveLength(3);
  expect(screen.queryByText(/Canal incorrecto/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("$0.00")).toBeTruthy();
});

it.each([
  { ...values, expensesCents: 799433, operatingResultCents: -126044 },
  { ...values, salesCents: 0, costCents: 0, grossMarginCents: 0, expensesCents: 0, operatingResultCents: 0 },
  { ...values, operatingResultCents: 573957 },
  { ...values, salesCents: NaN },
  { ...values, costCents: 501605.1 },
])("rejects unsupported flows rather than manufacturing a balance", (totals) => {
  const { container } = render(<FinancialFlow totals={totals} />);
  expect(container.querySelector("svg")).toBeNull();
});

it("keeps documented deductions and never sizes pending subtotals", () => {
  const container = renderPartial();
  expect(screen.getByText("−$6,000.00")).toBeTruthy();
  expect(screen.getByText("−$1,250.00")).toBeTruthy();
  expect(screen.getByText("Sin determinar")).toBeTruthy();
  expect(container.querySelector("g.flow-margin, g.flow-result")).toBeNull();
  expect(container.textContent).not.toMatch(/9,000|7,750/);
  expect(container.querySelectorAll("g.flow-costs, g.flow-expenses")).toHaveLength(4);
});

function renderPartial(costCents = 600000, expensesCents = 125000) {
  return render(
    <FinancialFlow
      totals={{ salesCents: 1500000, costCents, expensesCents, grossMarginCents: 1500000 - costCents,
        operatingResultCents: 1500000 - costCents - expensesCents }}
      progress={{ cost: "partial", expenses: "partial", marginPending: true, reason: "Falta acreditar costos" }}
      channels={[{ label: "Pedidos", totalCents: 1100000 }, { label: "Puntos", totalCents: 400000 }]}
      onOpen={vi.fn()}
    />,
  ).container;
}

it.each([[600000, 125000], [1, 1499999], [1500000, 1500000]])(
  "keeps partial expenses clear of the cost endpoint at %i and %i cents",
  (cost, expenses) => {
    const container = renderPartial(cost, expenses);
    const wide = container.querySelector(".flow-wide")!;
    const cap = wide.querySelector(".flow-costs > rect")!;
    const path = wide.querySelector(".flow-expenses path")!.getAttribute("d")!;
    const [x, y] = path.slice(1).split(" ").map(Number);
    const thickness = expenses / 1500000 * 160;
    expect(Number(wide.querySelector(".flow-expenses > rect")!.getAttribute("height"))).toBe(thickness);
    expect(x).toBeGreaterThan(Number(cap.getAttribute("x")) + Number(cap.getAttribute("width")));
    expect(y).toBeGreaterThan(0);
    expect(y + thickness).toBeLessThanOrEqual(242);
  },
);

it("keeps mobile guides outside even full-width partial deductions", () => {
  const container = renderPartial(1500000, 1500000);
  for (const [stage, key] of [["first", "costs"], ["second", "expenses"]]) {
    const svg = container.querySelector(".flow-" + stage)!;
    const start = (selector: string) => Number(svg.querySelector(selector)!.getAttribute("d")!.slice(1).split(" ")[0]);
    expect(start(".flow-guide")).toBeLessThan(start(".flow-" + key + " path"));
    expect(svg.querySelector("g > rect")!.getAttribute("width")).toBe("160");
  }
});

it("announces partial percentages, channels and the missing evidence alongside stable button names", () => {
  renderPartial();
  for (const [name, description] of [
    ["Ventas reconocidas · $15,000.00", "100.00% Pedidos · $11,000.00 Puntos · $4,000.00"],
    ["Costo acreditado · parcial · −$6,000.00", "40.00%"],
    ["Gastos acreditados · parcial · −$1,250.00", "8.33%"],
    ["Resultado operativo · Sin determinar", "Falta acreditar costos"],
  ]) {
    expect(screen.getByRole("button", { name, description })).toBeTruthy();
  }
});

const partialExpenses = {
  cost: "known",
  expenses: "partial",
  marginPending: false,
  reason: "Falta acreditar gastos",
} as const;

const knownMargin = {
  salesCents: 1500000,
  costCents: 600000,
  grossMarginCents: 900000,
  expensesCents: 125000,
  operatingResultCents: 775000,
};

it.each([125000, 899999, 900000])("connects %i expense cents to the known margin on both axes", (expensesCents) => {
  const { container } = render(
    <FinancialFlow totals={{ ...knownMargin, expensesCents }} progress={partialExpenses} />,
  );
  const size = expensesCents / 1500000 * 160;
  for (const vertical of [false, true]) {
    const svg = container.querySelector(vertical ? ".flow-second" : ".flow-wide")!;
    const coordinates = (selector: string) =>
      svg.querySelector(selector)!.getAttribute("d")!.slice(1).split(" ").map(Number);
    const [x, y] = coordinates(".flow-expenses path");
    const [gx, gy] = coordinates(".flow-guide");
    const cap = svg.querySelector(".flow-expenses > rect")!;
    expect(vertical ? y : x).toBe(vertical ? 0 : 500);
    expect((vertical ? x : y) + size).toBeCloseTo(96, 10);
    expect(vertical ? gx : gy).toBeLessThan(vertical ? x : y);
    expect(Number(cap.getAttribute(vertical ? "width" : "height"))).toBe(size);
    expect(Number(cap.getAttribute(vertical ? "x" : "y"))).toBeCloseTo(
      vertical ? Math.min(180 - size, 134 - size / 2) : 242 - size, 10,
    );
    expect(svg.querySelector("g.flow-result")).toBeNull();
  }
});

it("keeps expenses above the known margin readable without a fictitious ribbon", () => {
  const { container } = render(
    <FinancialFlow totals={{ ...knownMargin, expensesCents: 900001 }} progress={partialExpenses} />,
  );
  expect(screen.getByText("−$9,000.01")).toBeTruthy();
  expect(screen.getByText("Sin determinar")).toBeTruthy();
  expect(container.querySelector("g.flow-expenses, g.flow-result")).toBeNull();
});

it.each([
  ["costCents", 160000.5, "costs"],
  ["expensesCents", NaN, "expenses"],
  ["grossMarginCents", Infinity, "margin"],
  ["salesCents", Number.MAX_SAFE_INTEGER + 1, "sales"],
] as const)("keeps the source accessible for invalid %s without deriving figures", (field, value, key) => {
  const open = vi.fn();
  const { container } = render(
    <FinancialFlow
      totals={{ ...knownMargin, salesCents: 400000, costCents: 160000, grossMarginCents: 240000,
        operatingResultCents: 115000, [field]: value }}
      channels={[{ label: "Pedidos", totalCents: 400000 }]}
      progress={partialExpenses}
      onOpen={open}
    />,
  );
  expect(screen.getByText("Sin determinar")).toBeTruthy();
  expect(container.textContent).not.toMatch(/NaN|Infinity|%|1,150/);
  expect(container.querySelector("svg")).toBeNull();
  if (key === "costs" || key === "sales") expect(container.textContent).not.toContain("$2,400.00");
  fireEvent.click(screen.getByRole("button", { name: /Importe inválido/ }));
  expect(open).toHaveBeenCalledWith(key);
});

it("ignores uncredited placeholders and keeps pending guides without monetary widths", () => {
  const { container } = render(
    <FinancialFlow
      totals={{ ...knownMargin, costCents: NaN, grossMarginCents: Infinity, operatingResultCents: NaN }}
      progress={{ ...partialExpenses, cost: "pending", marginPending: true }}
    />,
  );
  expect(screen.getAllByText("Pendiente")).toHaveLength(2);
  expect(screen.getByText("8.33%")).toBeTruthy();
  expect(container.querySelectorAll("path.flow-guide")).toHaveLength(3);
  expect(container.querySelector("g.flow-costs, g.flow-margin, g.flow-result, .flow-guide[data-axis]")).toBeNull();
});
