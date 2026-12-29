// @vitest-environment jsdom
// #864: ONE drilldown pattern for every figure — header, search, filters,
// rows, footer and coverage identical across ventas, costo, ganancia,
// gastos y resultado. Exact-cents fixture from the issue:
// 11,749.94 − 5,016.05 = 6,733.89 − 994.33 = 5,739.56, all to the cent.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BreakdownSheet, type BreakdownRow } from "./BreakdownSheet";

const SALE = 1174994;
const COST = 501605;
const EXPENSE = 99433;
const MARGIN = SALE - COST; // 673389
const RESULT = MARGIN - EXPENSE; // 573956

// Synthetic November: two settled orders, one point cut, a $0 evidence row
// and one negative posventa adjustment — every figure is the exact sum.
const salesRows: BreakdownRow[] = [
  { date: "2026-11-12", reference: "#A1", concept: "Pedido completamente liquidado", amountCents: 700000, orderId: "o1", customerName: "Ana", kind: "sale" },
  { date: "2026-11-20", reference: "#A2", concept: "Pedido completamente liquidado", amountCents: 480000, orderId: "o2", customerName: "Beatriz", kind: "sale" },
  { date: "2026-11-30", reference: "corte_x", concept: "Punto · Marisela Nails", amountCents: 400, kind: "sale" },
  { date: "2026-11-26", reference: "#A3", concept: "Devolución confirmada", amountCents: -5406, orderId: "o3", customerName: "Ana", kind: "sale" }, // −$54.06 → net 1,174,994
];
const costRows: BreakdownRow[] = [
  { date: "2026-11-12", reference: "#A1", concept: "Costo de Aro", amountCents: -300000, orderId: "o1", customerName: "Ana", kind: "cost" },
  { date: "2026-11-20", reference: "#A2", concept: "Costo de Kit", amountCents: -201605, orderId: "o2", customerName: "Beatriz", kind: "cost" },
];
const expenseRows: BreakdownRow[] = [
  { date: "2026-11-05", reference: "gasto_1", concept: "Envío paquetería", amountCents: -40000, kind: "expense" },
  { date: "2026-11-18", reference: "gasto_2", concept: "Papel de empaque", amountCents: -59433, kind: "expense" },
];

afterEach(cleanup);

describe("#864 — patrón único de desglose", () => {
  it("todo el desglose reconcilia a centavo: ventas − costo = margen − gastos = resultado", () => {
    expect(SALE).toBe(1174994);
    expect(COST).toBe(501605);
    expect(MARGIN).toBe(673389);
    expect(EXPENSE).toBe(99433);
    expect(RESULT).toBe(573956);
    for (const rows of [salesRows, costRows, expenseRows]) {
      expect(Number.isSafeInteger(rows.reduce((sum, row) => sum + row.amountCents, 0))).toBe(true);
    }
    expect(salesRows.reduce((s, r) => s + r.amountCents, 0)).toBe(SALE);
    expect(costRows.reduce((s, r) => s + r.amountCents, 0)).toBe(-COST);
    expect(expenseRows.reduce((s, r) => s + r.amountCents, 0)).toBe(-EXPENSE);
    expect([...salesRows, ...costRows].reduce((s, r) => s + r.amountCents, 0)).toBe(MARGIN);
    expect([...salesRows, ...costRows, ...expenseRows].reduce((s, r) => s + r.amountCents, 0)).toBe(RESULT);
  });

  it("un encabezado, buscador y pie idénticos en la hoja plana y en la compuesta por tipo", () => {
    const { unmount } = render(
      <BreakdownSheet open onClose={() => {}} title="¿De dónde salen estos $5,016.05?"
        concept="Costo de los productos vendidos" period="noviembre 2026" rows={costRows} groupBy="customer" />,
    );
    expect(screen.getByText(/¿De dónde salen estos \$5,016\.05\?/)).toBeInTheDocument();
    expect(screen.getByText("Costo de los productos vendidos · noviembre 2026 · hora Centro de México")).toBeInTheDocument();
    expect(screen.getByLabelText("Buscar por folio, clienta o concepto")).toBeInTheDocument();
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("−$5,016.05");
    const anSection = screen.getByRole("region", { name: "Ana" });
    expect(within(anSection).getByRole("button", { name: "Ver pedido #A1" })).toBeInTheDocument();
    unmount();

    render(
      <BreakdownSheet open onClose={() => {}} title="¿De dónde salen estas $5,739.56?"
        concept="Resultado operativo (ventas − costo − gastos)" period="noviembre 2026"
        rows={[...salesRows, ...costRows, ...expenseRows]} kindFilter groupBy="kind" />,
    );
    expect(screen.getByText(/¿De dónde salen estas \$5,739\.56\?/)).toBeInTheDocument();
    expect(screen.getByLabelText("Buscar por folio, clienta o concepto")).toBeInTheDocument();
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("$5,739.56");
    // Composite groups by kind, each subtotal exact.
    expect(within(screen.getByRole("region", { name: "Ventas" })).getByText("$11,749.94")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Costos" })).getByText("−$5,016.05")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Gastos" })).getByText("−$994.33")).toBeInTheDocument();
  });

  it("la búsqueda distingue el subtotal filtrado del total original y conserva el contexto", () => {
    render(
      <BreakdownSheet open onClose={() => {}} title="Detalle" concept="Gastos operativos del mes"
        period="noviembre 2026" rows={expenseRows} rowNoun="gasto" rowNounPlural="gastos" />,
    );
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "envío" } });
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("−$400.00");
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("−$994.33");
    expect(screen.getByText(/1 de 2 gastos mostrados/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "zzz" } });
    expect(screen.getByText("Sin gastos con esos criterios.")).toBeInTheDocument();
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("$0.00"); // empty ≠ unknown: 0 of THESE filters
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("−$994.33"); // the figure never became 0
  });

  it("conserva filas de $0 como evidencia y muestra los excluidos con su causa", () => {
    render(
      <BreakdownSheet open onClose={() => {}} title="Detalle" concept="Dinero recibido durante el mes"
        period="noviembre 2026"
        rows={[...salesRows, { date: "2026-11-02", reference: "#Z9", concept: "Cobro cancelado", amountCents: 0, kind: "collection" }]}
        excluded={[{ reference: "cobro_sin_fecha", amountCents: 15000, cause: "sin periodo confirmado" }]} />,
    );
    expect(screen.getByText("#Z9")).toBeInTheDocument(); // a $0 row stays visible evidence
    expect(screen.getByText("Fuera del total")).toBeInTheDocument();
    expect(screen.getByText(/cobro_sin_fecha/).textContent).toContain("$150.00");
    expect(screen.getByText(/cobro_sin_fecha/).textContent).toContain("sin periodo confirmado");
    expect(screen.getByText(/5 movimientos incluidos · 1 por verificar — cuadra con la cifra del panel/)).toBeInTheDocument();
  });
});

describe("#864 QA — el pie siempre visible dentro del sheet (móviles bajos)", () => {
  const manyRows: BreakdownRow[] = Array.from({ length: 300 }, (_, i) => ({
    date: "2026-11-01", reference: `#R${i}`, concept: `Pedido ${i}`, amountCents: 100 + i, orderId: `o${i}`, customerName: "Ana", kind: "sale",
  }));

  it("la lista flexiona (flex-1/min-h-0) y el pie queda anclado (shrink-0) con lista larga", () => {
    render(
      <BreakdownSheet open onClose={() => {}} title="Detalle" concept="Ventas" period="noviembre 2026" rows={manyRows} groupBy="customer" />,
    );
    const region = screen.getByRole("region", { name: "Movimientos" });
    expect(region.className).toContain("flex-1");
    expect(region.className).toContain("min-h-0");
    expect(region.className).not.toContain("max-h-[50vh]");
    const footer = screen.getByText("Suma del detalle").closest("div.mt-2")!;
    expect(footer.className).toContain("shrink-0");
    // Grouped sheets show every row at once (#455 contract); progressive
    // load stays for flat sheets only (P2 debt documented for groups).
    expect(screen.queryByText(/Mostrar más/)).toBeNull();
  });
});

describe("#911 — trazabilidad de cortes", () => {
  const base = { date: "2026-11-10", pointId: "p/1 +", concept: "Costo de venta en punto · Centro", amountCents: -12001, kind: "cost" };
  const first = { ...base, corteId: "corte_a?&", reference: "Corte · 10:15:00" };
  const second = { ...base, corteId: "corte_b#2", reference: "Corte · 10:15:00 · 2" };

  it("distingue cortes iguales, busca su referencia y abre el origen exacto sin perder el retorno", async () => {
    history.replaceState({ month: "2026-11" }, "", "/productos/cierre");
    render(<BreakdownSheet open onClose={() => {}} title="Detalle" concept="Costos" period="noviembre 2026"
      rows={[first, second]} groupBy="customer" verText="Ver pedido" />);
    const points = within(screen.getByRole("region", { name: "Puntos de venta" }));
    expect(points.getByText(first.reference)).toBeInTheDocument();
    expect(points.getByText(second.reference)).toBeInTheDocument();
    expect(points.getAllByText("Ver corte")).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/corte_a|corte_b|p\/1/);
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: second.reference } });
    expect(screen.getByText("Subtotal filtrado").parentElement).toHaveTextContent("−$120.01");
    expect(screen.getByText("Suma del detalle").parentElement).toHaveTextContent("−$240.02");
    fireEvent.click(screen.getByRole("button", { name: /Ver corte.*10:15:00 · 2/ }));
    expect(location.pathname + location.search).toBe("/ventas/puntos/p%2F1%20%2B?corte=corte_b%232");
    const back = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    history.back();
    await back;
    expect(location.pathname).toBe("/productos/cierre");
    expect(history.state).toEqual({ month: "2026-11" });
  });

  it("conserva grupos por tipo y solo enlaza gastos con ambas identidades", () => {
    const expense = { ...first, kind: "expense", concept: "Comisión de punto · Centro", amountCents: -301 };
    render(<BreakdownSheet open onClose={() => {}} title="Detalle" concept="Resultado" period="noviembre 2026"
      groupBy="kind" kindFilter rows={[first, expense, { ...expense, pointId: undefined }, { ...expense, corteId: undefined },
        { ...expense, pointId: " " }, ...expenseRows]} />);
    const expenses = within(screen.getByRole("region", { name: "Gastos" }));
    expect(expenses.getByText("−$1,006.37")).toBeInTheDocument();
    fireEvent.click(expenses.getByRole("button", { name: /Ver corte/ }));
    expect(location.search).toBe("?corte=corte_a%3F%26");
    expect(screen.getByText("Suma del detalle").parentElement).toHaveTextContent("−$1,126.38");
  });
});

describe("#980 — gasto suelto: concepto al frente y drilldown al registro", () => {
  it("el concepto humano encabeza el renglón, el folio queda secundario y el enlace hereda el mes del documento", () => {
    history.replaceState({}, "", "/productos/cierre");
    const loose: BreakdownRow = { date: "2026-12-20", reference: "#EXP_AB", concept: "Cinta navideña",
      amountCents: -8000, kind: "expense", expenseId: "exp_abc123def", folio: "#EXP_AB",
      sourceDate: "2026-11-08", expenseClass: "operating" };
    render(<BreakdownSheet open onClose={() => {}} title="Gastos operativos"
      concept="Gastos operativos del mes" period="diciembre 2026" rows={[loose]} groupBy="expenseClass"
      groupCount={(rows) => `${rows.length} renglones`} />);
    // El concepto guía la lectura; el folio y el registro original quedan atrás.
    expect(screen.getByText("Cinta navideña")).toBeInTheDocument();
    expect(screen.getByText(/folio #EXP_AB · registrada el/)).toBeInTheDocument();
    // El gasto VIVE en el mes de su documento: la consulta hereda noviembre,
    // no el mes del reconocimiento.
    fireEvent.click(screen.getByRole("button", { name: "Ver gasto · Cinta navideña" }));
    expect(location.pathname + location.search).toBe("/productos/gastos?mes=2026-11&gasto=exp_abc123def");
  });

  it("un gasto sin acreditación hereda el mes del reconocimiento", () => {
    history.replaceState({}, "", "/productos/cierre");
    const loose: BreakdownRow = { date: "2026-12-08", reference: "#EXP_AD", concept: "Cintas",
      amountCents: -3000, kind: "expense", expenseId: "exp_def456abc", folio: "#EXP_AD", expenseClass: "operating" };
    render(<BreakdownSheet open onClose={() => {}} title="Gastos operativos"
      concept="Gastos operativos del mes" period="diciembre 2026" rows={[loose]} groupBy="expenseClass" />);
    fireEvent.click(screen.getByRole("button", { name: "Ver gasto · Cintas" }));
    expect(location.pathname + location.search).toBe("/productos/gastos?mes=2026-12&gasto=exp_def456abc");
  });

  it("#980 r2: dos gastos con folio de 6 caracteres colisionado muestran el folio extendido — referencia sin ambigüedad", () => {
    history.replaceState({}, "", "/productos/cierre");
    const copas: BreakdownRow = { date: "2026-12-07", reference: "#EXP_E7", concept: "25 Copas de vino rosas",
      amountCents: -14790, kind: "expense", expenseId: "exp_e7b7897b", folio: "#EXP_E7", expenseClass: "operating" };
    const botellas: BreakdownRow = { date: "2026-12-08", reference: "#EXP_E7", concept: "Tarjetas para botella de vino",
      amountCents: -3200, kind: "expense", expenseId: "exp_e7c0d3bf", folio: "#EXP_E7", expenseClass: "operating" };
    render(<BreakdownSheet open onClose={() => {}} title="Gastos operativos"
      concept="Gastos operativos del mes" period="diciembre 2026" rows={[copas, botellas]} groupBy="expenseClass" />);
    expect(screen.getByText(/folio #EXP_E7B7/)).toBeInTheDocument();
    expect(screen.getByText(/folio #EXP_E7C0/)).toBeInTheDocument();
    expect(screen.queryByText("folio #EXP_E7")).not.toBeInTheDocument();
    // La búsqueda sigue al folio mostrado: el folio ambiguo ya no existe.
    fireEvent.change(screen.getByLabelText("Buscar por folio, clienta o concepto"), { target: { value: "#EXP_E7B7" } });
    expect(screen.getByText("25 Copas de vino rosas")).toBeInTheDocument();
    expect(screen.queryByText("Tarjetas para botella de vino")).not.toBeInTheDocument();
  });
});
