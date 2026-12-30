// @vitest-environment jsdom
// #987 — the cost breakdown panel: three grouping modes reconciling to the
// cent, accent-free search, historical weighted average per product, channel
// filters, expandable groups and session restoration. Synthetic fixture only.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCostPanelForTests } from "./costBreakdownRestore";
import { CostBreakdownSheet } from "./CostBreakdownSheet";
import type { CostOrderMeta, CostRowLike } from "../../lib/costBreakdown";

beforeEach(() => resetCostPanelForTests());
afterEach(cleanup);

const orders: CostOrderMeta[] = [
  {
    id: "orderA", folioLabel: "OLV-000001", partner: false, customerName: "Ana",
    items: [
      { productId: "p1", variantId: "v1", variantColor: "Oro", variantSize: "16 cm", productName: "Aretes Luna", quantity: 2, cost: 100 },
      { productId: "p1alt", productName: "Aretes Luna", quantity: 1, cost: 150 },
    ],
  },
  {
    id: "orderB", folioLabel: "OLV-000002", partner: true, customerName: "Bety",
    items: [{ productId: "p1", variantId: "v1", variantColor: "Oro", variantSize: "16 cm", productName: "Aretes Luna", quantity: 3, cost: 90 }],
  },
  {
    id: "orderC", folioLabel: "OLV-000003", partner: false, customerName: "Caro",
    items: [{ productId: "p3", productName: "Pulsera Sol", quantity: 1, cost: 500 }],
  },
  {
    id: "orderD", folioLabel: "OLV-000004", partner: false, customerName: "Dany",
    items: [
      { productId: "p4", productName: "Dije Cruz", quantity: 1, cost: 200 },
      { productId: "p5", productName: "Dije Cruz", quantity: 1, cost: 200 },
    ],
  },
  {
    id: "orderE", folioLabel: "OLV-000005", partner: false, customerName: "Eva",
    // The row's historical name matches no line of its own order → byname.
    items: [{ productId: "p6", productName: "Anillo Perla", quantity: 1, cost: 80 }],
  },
];

const rows: CostRowLike[] = [
  { date: "2026-12-03", reference: "A000001", orderId: "orderA", customerName: "Ana", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -20000, evidence: "verified" },
  { date: "2026-12-03", reference: "A000001", orderId: "orderA", customerName: "Ana", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -15000, evidence: "verified" },
  { date: "2026-12-10", reference: "A000001", orderId: "orderA", concept: "Costo reversible de Aretes Luna (pieza devuelta)", productName: "Aretes Luna", amountCents: 10000, evidence: "verified" },
  { date: "2026-12-08", reference: "B000002", orderId: "orderB", customerName: "Bety", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -27000, evidence: "verified" },
  { date: "2026-11-28", reference: "C000003", orderId: "orderC", customerName: "Caro", concept: "Costo de Pulsera Sol", productName: "Pulsera Sol", amountCents: -50000, evidence: "verified" },
  { date: "2026-12-05", reference: "corteK1", pointId: "point1", corteId: "corteK1", concept: "Costo de venta en punto · Mercado Jalisco", amountCents: -12345, evidence: "verified", cut: { pointId: "point1", corteId: "corteK1", date: "2026-12-05", label: "Mercado Jalisco" } },
  { date: "2026-12-20", reference: "adj1", pointId: "point1", corteId: "corteK2", concept: "Ajuste de costo de punto", amountCents: -678, evidence: "verified" },
  { date: "2026-11", reference: "reg-1", concept: "Regularización histórica de costo", amountCents: -9999, evidence: "verified" },
  { date: "2026-12-15", reference: "D000004", orderId: "orderD", customerName: "Dany", concept: "Costo de Dije Cruz", productName: "Dije Cruz", amountCents: -20000, evidence: "verified" },
  { date: "2026-12-16", reference: "E000005", orderId: "orderE", customerName: "Eva", concept: "Costo de Collar Nube", productName: "Collar Nube", amountCents: -8000, evidence: "verified" },
];

const TOTAL = rows.reduce((sum, row) => sum + row.amountCents, 0);

const renderPanel = (override?: Partial<Parameters<typeof CostBreakdownSheet>[0]>) =>
  render(
    <CostBreakdownSheet
      open onClose={() => {}} title="¿De dónde salen estos −$1,530.22?"
      restoreKey="store1:2026-12" rows={rows} orders={orders} period="diciembre 2026"
      {...override}
    />,
  );

const summaries = (container?: HTMLElement) =>
  Array.from((container ?? document.body).querySelectorAll("summary"));

const groupSummary = (title: string, container?: HTMLElement) =>
  summaries(container).find(entry => entry.textContent?.includes(title));

const chip = (label: string) => screen.getByRole("button", { name: new RegExp(label) });

describe("#987 — desglose de costo por producto, pedido y canal", () => {
  it("los tres modos reconcilian al centavo con el mismo panel sin filtros", () => {
    expect(TOTAL).toBe(-153022);
    for (const mode of ["Por producto", "Por pedido", "Por canal"] as const) {
      const { unmount } = renderPanel({ restoreKey: `mode:${mode}` });
      fireEvent.click(chip(mode));
      const footer = screen.getByText("Suma del detalle").parentElement!;
      expect(footer.textContent).toContain("−$1,530.22");
      unmount();
      resetCostPanelForTests();
    }
  });

  it("modo producto: grupos separados por identidad estable, unidades y promedio ponderado", () => {
    const { container } = renderPanel();
    // Two name-twin products with different stable ids → two separate groups.
    expect(summaries(container).filter(entry => entry.textContent?.includes("Aretes Luna")).length).toBe(2);
    // Chip counts describe groups per dimension.
    expect(chip("Por producto").textContent).toContain("6");
    // The resolved P1 group: units 5, weighted average 47,000/5 = 9400.
    const luna = groupSummary("Aretes Luna", container)!;
    expect(luna.textContent).toContain("5 pzas");
    expect(luna.textContent).toContain("$94.00");
    fireEvent.click(luna);
    expect(luna.textContent).toContain("−$370.00"); // reversal keeps its importe in the total
    expect(within(luna.closest("details")!).getByText(/devolución/)).toBeInTheDocument();
  });

  it("búsqueda sin acentos filtra filas y el pie mantiene el total canónico junto al subtotal", () => {
    const { container } = renderPanel();
    const search = screen.getByLabelText("Buscar por producto, folio, clienta o concepto");
    fireEvent.change(search, { target: { value: "pulséra" } });
    expect(summaries(container).length).toBe(1);
    expect(summaries(container)[0].textContent).toContain("Pulsera Sol");
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("−$500.00");
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("−$1,530.22");
    expect(screen.getByText(/1 de 10 contribuciones/)).toBeInTheDocument();
  });

  it("modo pedido: folio canónico como título, cortes etiquetados por origen, nada inventado", () => {
    const { container } = renderPanel({ restoreKey: "mode:order" });
    fireEvent.click(chip("Por pedido"));
    expect(groupSummary("OLV-000001", container)).toBeTruthy();
    const corte = groupSummary("Mercado Jalisco", container)!;
    expect(corte.textContent).toContain("−$123.45");
    expect(screen.getByText("Sin pedido identificado")).toBeInTheDocument();
    const footer = screen.getByText("Suma del detalle").parentElement!;
    expect(footer.textContent).toContain("−$1,530.22");
  });

  it("modo canal: cuatro grupos por clasificación histórica acreditada", () => {
    const { container } = renderPanel({ restoreKey: "mode:channel" });
    fireEvent.click(chip("Por canal"));
    for (const title of ["Pedidos directos", "Partners", "Puntos de venta", "Canal no determinable"]) {
      expect(groupSummary(title, container)).toBeTruthy();
    }
  });

  it("el filtro de canal combina con la búsqueda", () => {
    const { container } = renderPanel();
    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "partner" } });
    expect(summaries(container).length).toBe(1);
    // Mode stays product; the channel filter narrows to Bety's partner row.
    expect(summaries(container)[0].textContent).toContain("Aretes Luna");
    expect(summaries(container)[0].textContent).toContain("3 pzas");
    expect(screen.getByText(/1 de 10 contribuciones/)).toBeInTheDocument();
  });

  it("sin coincidencias muestra estado explícito y nunca sustituye el total", () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText("Buscar por producto, folio, clienta o concepto"), { target: { value: "zzz" } });
    expect(screen.getByText("Sin contribuciones con esos criterios.")).toBeInTheDocument();
    expect(screen.getByText("Suma del detalle").parentElement!.textContent).toContain("−$1,530.22");
  });

  it("identidad no determinable y no disponible son grupos explícitos", () => {
    const { container } = renderPanel();
    for (const title of ["Identidad no determinable", "Identidad no disponible", "Sin producto identificado"]) {
      expect(groupSummary(title, container)).toBeTruthy();
    }
  });

  it("ordenar por unidades pone primero el grupo con más acreditadas", () => {
    const { container } = renderPanel();
    fireEvent.change(screen.getByLabelText("Ordenar por"), { target: { value: "units" } });
    const first = summaries(container)[0];
    expect(first.textContent).toContain("Aretes Luna");
    expect(first.textContent).toContain("5 pzas");
  });

  it("la acción de fila lleva nombre accesible específico", () => {
    const { container } = renderPanel({ sourceActions: { verLabel: (row) => `Ver pedido ${row.orderFolio} de ${row.customerName}`, onVer: () => {} } });
    fireEvent.click(groupSummary("Aretes Luna", container)!);
    const verButtons = screen.getAllByRole("button", { name: "Ver pedido OLV-000001 de Ana" });
    expect(verButtons.length).toBeGreaterThanOrEqual(1); // both Ana rows carry the specific name
  });

  it("restaura agrupación, búsqueda y filtro al regresar", () => {
    const { unmount } = renderPanel();
    fireEvent.click(chip("Por pedido"));
    fireEvent.change(screen.getByLabelText("Buscar por producto, folio, clienta o concepto"), { target: { value: "cruz" } });
    unmount();
    const second = renderPanel();
    expect(groupSummary("OLV-000004", second.container)).toBeTruthy();
    expect(screen.getByLabelText("Buscar por producto, folio, clienta o concepto")).toHaveValue("cruz");
    expect(summaries(second.container).length).toBe(1);
  });

  it("sin filas muestra el estado vacío del periodo", () => {
    renderPanel({ rows: [] });
    expect(screen.getByText("Sin renglones de costo en este periodo.")).toBeInTheDocument();
  });

  it("periodo parcial anuncia evidencia pendiente en el pie", () => {
    renderPanel({ partial: true, rows: [] });
    expect(screen.getByText("Suma parcial").parentElement!.textContent).toContain("Pendiente");
  });
});
