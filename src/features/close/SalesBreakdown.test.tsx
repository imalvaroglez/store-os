// @vitest-environment jsdom
import { takeReturnOrigin } from "../../lib/returnOrigin";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SalesBreakdown, groupSales, saleDetail, type SalesBreakdownRow } from "./SalesBreakdown";

// November 2026 shape, synthetic names: settled orders, one month-precision settlement and one
// point-of-sale cut. An order that is not completely settled has no sale row at all.
const row = (patch: Partial<SalesBreakdownRow> & Pick<SalesBreakdownRow, "reference" | "amountCents" | "customerName">): SalesBreakdownRow => ({
  date: "2026-11-10", concept: "Pedido completamente liquidado", orderId: `order_${patch.reference.slice(1)}`, ...patch,
});
const rows: SalesBreakdownRow[] = [
  row({ reference: "#111111", customerName: "Karina Vargas", amountCents: 230500, date: "2026-11-12" }),
  row({ reference: "#222222", customerName: "Karina Vargas", amountCents: 33000, date: "2026-11-26" }),
  row({ reference: "#333333", customerName: "Sofía Zamora", amountCents: 18500, date: "2026-11-01" }),
  row({ reference: "#444444", customerName: "Sofía Zamora", amountCents: 65000, date: "2026-11-01" }),
  row({ reference: "#555555", customerName: "Fernanda Almaráz", amountCents: 29000, date: "2026-11" }),
  { reference: "corte_abc", concept: "Punto · Marisela Nails", amountCents: 37000, date: "2026-11-30" },
];

afterEach(cleanup);

const region = (name: string) => screen.getByRole("region", { name }) as HTMLElement;

describe("sales breakdown", () => {
  it("groups by clienta with exact subtotals: largest first, points of sale last, orders by date", () => {
    const groups = groupSales(rows);
    expect(groups.map((group) => group.name)).toEqual(["Karina Vargas", "Sofía Zamora", "Fernanda Almaráz", "Puntos de venta"]);
    expect(groups.map((group) => group.totalCents)).toEqual([263500, 83500, 29000, 37000]);
    expect(groups.map((group) => group.count)).toEqual(["2 pedidos", "2 pedidos", "1 pedido", "1 corte"]);
    expect(groups[0].rows.map((order) => order.reference)).toEqual(["#111111", "#222222"]);
    // Every subtotal is the exact sum of its rows and the groups reconcile to the sales figure.
    for (const group of groups) expect(group.rows.reduce((sum, order) => sum + order.amountCents, 0)).toBe(group.totalCents);
    expect(groups.reduce((sum, group) => sum + group.totalCents, 0)).toBe(rows.reduce((sum, order) => sum + order.amountCents, 0));
    expect(groupSales([row({ reference: "#999999", customerName: undefined, amountCents: 100 })])[0].name).toBe("Sin clienta");
  });

  it("states each sale at the precision the evidence holds and never invents a day", () => {
    expect(saleDetail(rows[0])).toBe("Liquidado 12 nov 2026");
    expect(saleDetail(rows[4])).toBe("Liquidado en noviembre de 2026");
    expect(saleDetail(rows[5])).toBe("Punto · Marisela Nails");
    expect(saleDetail(row({ reference: "#777777", customerName: "Ana", amountCents: 100, concept: "Venta entregada · Aro", date: "2026-11-03" }))).toBe("Venta entregada · Aro");
  });

  it("shows clienta → folio, settlement date and amount, with subtotals and the total that reconciles", () => {
    render(<SalesBreakdown rows={rows} subtitle="Ventas de pedidos liquidados y puntos · noviembre 2026" />);
    const karina = region("Karina Vargas");
    expect(within(karina).getByRole("heading", { name: /Karina Vargas · 2 pedidos/ })).toBeInTheDocument();
    expect(within(karina).getByText("$2,635.00")).toBeInTheDocument();
    const first = within(karina).getByText("#111111").closest("div[class*='min-h-10']") as HTMLElement;
    expect(within(first).getByText("Liquidado 12 nov 2026")).toBeInTheDocument();
    expect(within(first).getByText("$2,305.00")).toBeInTheDocument();
    const sofia = region("Sofía Zamora");
    expect(within(sofia).queryByText("Liquidado en noviembre de 2026")).toBeNull();
    const fernanda = region("Fernanda Almaráz");
    expect(within(fernanda).getByText("Liquidado en noviembre de 2026")).toBeInTheDocument();
    const point = region("Puntos de venta");
    expect(within(point).getByText("Corte del 30 nov 2026")).toBeInTheDocument();
    expect(within(point).queryByRole("button")).toBeNull(); // a cut is not an order to open
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("$4,130.00");
    expect(screen.getByText(/6 ventas · 3 clientas · 1 corte de punto de venta — cuadra con la cifra del panel\./)).toBeInTheDocument();
  });

  it("keeps the way to each order and searches by folio or clienta without losing the true total", () => {
    render(<SalesBreakdown rows={rows} subtitle="Ventas" />);
    fireEvent.click(screen.getByRole("button", { name: "Ver pedido #222222 de Karina Vargas" }));
    expect(takeReturnOrigin("order_222222")).toBe("/productos/cierre");
    expect(window.location.pathname).toBe("/pedidos/order_222222/ver");
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "sofía" } });
    expect(screen.queryByRole("region", { name: "Karina Vargas" })).toBeNull();
    expect(screen.getByRole("region", { name: "Sofía Zamora" })).toBeInTheDocument();
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("$835.00");
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("$4,130.00");
    expect(screen.getByText(/2 de 6 ventas mostradas/)).toBeInTheDocument();
    // Subtotals under a search describe only what is on screen.
    expect(within(region("Sofía Zamora")).getByRole("heading", { name: /Sofía Zamora · 2 pedidos/ })).toBeInTheDocument();
    expect(screen.queryByText(/cuadra con la cifra del panel/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "#111111" } });
    expect(screen.getByText("#111111")).toBeInTheDocument();
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("$2,305.00");
    expect(within(region("Karina Vargas")).getByRole("heading", { name: /Karina Vargas · 1 pedido/ })).toBeInTheDocument();
    expect(within(region("Karina Vargas")).getByText("$2,305.00", { selector: "span.font-semibold" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "zzz-ajeno" } });
    expect(screen.getByText("Sin ventas con esos criterios.")).toBeInTheDocument();
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("$0.00");
  });
});

describe("#911 — canales del cierre vivo", () => {
  const cut = { date: "2026-11-10", reference: "cut", corteId: "cut", pointId: "local/1", concept: "Punto · Centro", amountCents: 400000 };
  const order = row({ reference: "#123456", customerName: undefined, amountCents: 1100000 });

  it.each([true, false])("separa el corte sin prefijo y conserva los centavos (parcial=%s)", (partial) => {
    expect(groupSales([order, cut])).toMatchObject([
      { name: "Sin clienta", count: "1 pedido", totalCents: 1100000 },
      { name: "Puntos de venta", count: "1 corte", totalCents: 400000 },
    ]);
    render(<SalesBreakdown rows={[order, cut]} subtitle="Ventas" partial={partial} />);
    expect(within(region("Sin clienta")).getByText("#123456")).toBeInTheDocument();
    const points = within(region("Puntos de venta"));
    expect(points.queryByText("cut")).toBeNull();
    expect(points.getAllByText("$4,000.00")).toHaveLength(2);
    expect(screen.getByText(partial ? "Suma parcial" : "Suma del detalle").parentElement).toHaveTextContent("$15,000.00");
    fireEvent.click(points.getByRole("button", { name: /Ver corte/ }));
    expect(location.pathname + location.search).toBe("/ventas/puntos/local%2F1?corte=cut");
  });

  it("separa a la clienta homónima y respeta orderId aunque el folio parezca un corte", () => {
    const client = { ...order, reference: "corte_123", customerName: "Puntos de venta" };
    const groups = groupSales([client, cut]);
    expect(groups.map(group => group.count)).toEqual(["1 pedido", "1 corte"]);
    expect(new Set(groups.map(group => group.key)).size).toBe(2);
    render(<SalesBreakdown rows={[client, cut]} subtitle="Ventas" />);
    expect(screen.getByRole("heading", { name: /Puntos de venta · 1 pedido/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Puntos de venta · 1 corte/ })).toBeInTheDocument();
    expect(screen.getByText("corte_123")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver pedido corte_123 de Puntos de venta" }));
    expect(location.pathname).toBe("/pedidos/order_123456/ver");
  });
});

it("distingue dos cortes vivos de igual fecha e importe y mantiene la fecha con una referencia de Puntos", () => {
  const cuts = ["corte_a", "corte_b"].map(corteId => ({
    pointId: "local", corteId, reference: corteId, date: "2026-11-10", concept: "Punto · Centro", amountCents: 200000,
  }));
  const { rerender } = render(<SalesBreakdown rows={cuts} subtitle="Ventas" />);
  expect(screen.getByText(/2 cortes$/)).toBeInTheDocument();
  expect(screen.getByText("Suma del detalle").parentElement).toHaveTextContent("$4,000.00");
  expect(document.body.textContent).not.toMatch(/corte_a|corte_b/);
  const buttons = screen.getAllByRole("button", { name: /Ver corte/ });
  expect(buttons).toHaveLength(2);
  expect(buttons[0].getAttribute("aria-label")).not.toEqual(buttons[1].getAttribute("aria-label"));
  fireEvent.click(buttons[0]);
  expect(location.search).toBe("?corte=corte_a");
  fireEvent.click(buttons[1]);
  expect(location.search).toBe("?corte=corte_b");
  rerender(<SalesBreakdown rows={[{ ...cuts[0], reference: "Corte · 10:15:00" }]} subtitle="Ventas" />);
  expect(screen.getByText("Corte · 10:15:00")).toBeInTheDocument();
  expect(screen.getByText("10 nov 2026")).toBeInTheDocument();
});
