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
  const { container } = render(<FinancialFlow
    totals={{ salesCents: 1500000, costCents: 600000, expensesCents: 125000, grossMarginCents: 900000, operatingResultCents: 775000 }}
    progress={{ cost: "partial", expenses: "partial", marginPending: true, reason: "Falta acreditar costos" }}
    channels={[{ label: "Pedidos", totalCents: 1100000 }, { label: "Puntos", totalCents: 400000 }]}
    onOpen={vi.fn()} />);
  expect(screen.getByText("−$6,000.00")).toBeTruthy();
  expect(screen.getByText("−$1,250.00")).toBeTruthy();
  expect(screen.getByText("Sin determinar")).toBeTruthy();
  expect(container.querySelector("g.flow-margin, g.flow-result")).toBeNull();
  expect(container.textContent).not.toMatch(/9,000|7,750/);
  expect(container.querySelectorAll("g.flow-costs, g.flow-expenses")).toHaveLength(4);
});
