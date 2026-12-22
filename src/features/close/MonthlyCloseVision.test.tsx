// @vitest-environment jsdom
// #903 (PO 21-dic) · #880 — oráculo independiente de la composición del
// cierre. Los importes de los fixtures A y B están calculados A MANO y se
// afirman como literales: la prueba no vuelve a derivar lo que fiscalmente
// debe leerse en pantalla. Sin cifras ni capturas privadas: datos sintéticos.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { MonthlyCloseScreen } from "./MonthlyCloseScreen";
import type { LooseExpense, Order, OrderPayment, PointOperation, PointOfSale, Product } from "../../types";
import { monthlyClose, type CloseMonth } from "../../lib/monthlyClose";
import { collectionsSourcesFingerprint } from "../../lib/closeAuthorization";

const mocks = vi.hoisted(() => ({
  state: {
    orders: [] as Order[],
    expenses: [] as LooseExpense[],
    pointOperations: [] as PointOperation[],
    points: [] as PointOfSale[],
    products: [] as Product[],
  },
  activeStore: { id: "s1", name: "Tienda", type: "inventory_tiered", ownerUid: undefined as string | undefined, memberUids: [] as string[] },
  loadOrderPaymentsDocs: vi.fn(),
  loadUndatedPaymentDateConfirmations: vi.fn(),
  confirmUndatedPaymentDate: vi.fn(),
  loadCloseCore: vi.fn(),
  loadHistoricalFinancialAdjustments: vi.fn(),
  loadSettlementCloseEvidence: vi.fn(),
  draftOwnerId: undefined as string | undefined,
  loadLatestClose: vi.fn(async (_storeId: string, _periodKey: string) => null as unknown),
  loadCloseAdjustmentsForStore: vi.fn(async () => [] as unknown[]),
  loadAdoptedCostBases: vi.fn(async () => [] as unknown),
  adoptCostBase: vi.fn(async (base: unknown) => base),
  loadCloseReconciliation: vi.fn(async () => null as unknown),
  loadStoreProfitDistributions: vi.fn(async () => [] as unknown),
  saveCloseReconciliation: vi.fn(async (doc_: unknown) => doc_),
  saveStatementImport: vi.fn(async (doc_: unknown) => doc_),
  watchCloseEvidence: vi.fn((_storeId: string, _period: string, _onExternalChange: () => void) => () => {}),
  authorizeMonthlyClose: vi.fn(),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ state: mocks.state, activeStore: mocks.activeStore, stateStatus: "ready", draftOwnerId: mocks.draftOwnerId ?? "u_owner" }) }));
vi.mock("../../app/firebase/firestoreData", () => ({
  loadOrderPaymentsDocs: mocks.loadOrderPaymentsDocs,
  loadUndatedPaymentDateConfirmations: mocks.loadUndatedPaymentDateConfirmations,
  confirmUndatedPaymentDate: mocks.confirmUndatedPaymentDate,
  loadCloseCore: mocks.loadCloseCore,
  loadHistoricalFinancialAdjustments: mocks.loadHistoricalFinancialAdjustments,
  loadSettlementCloseEvidence: mocks.loadSettlementCloseEvidence,
  loadLatestClose: mocks.loadLatestClose,
  loadCloseAdjustmentsForStore: mocks.loadCloseAdjustmentsForStore,
  authorizeMonthlyClose: mocks.authorizeMonthlyClose,
  loadAdoptedCostBases: mocks.loadAdoptedCostBases,
  adoptCostBase: mocks.adoptCostBase,
  loadCloseReconciliation: mocks.loadCloseReconciliation,
  saveCloseReconciliation: mocks.saveCloseReconciliation,
  saveStatementImport: mocks.saveStatementImport,
  loadStoreProfitDistributions: mocks.loadStoreProfitDistributions,
  watchCloseEvidence: (...args: Parameters<NonNullable<typeof mocks.watchCloseEvidence>>) => mocks.watchCloseEvidence(...args),
}));

// Fixtures are built relative to the CURRENT CDMX month so the suite never
// breaks at a month boundary (the reviewed concluded month is month − 1).
function monthKey(offset: number): CloseMonth {
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
  const [year, month] = now.split("-").map(Number);
  const zeroBased = year * 12 + (month - 1) + offset;
  return { year: Math.floor(zeroBased / 12), month: (zeroBased % 12) + 1 };
}
function iso(monthsBack: number, day: number): string {
  const { year, month } = monthKey(-monthsBack);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T12:00:00.000Z`;
}
const periodKeyOf = (m: CloseMonth) => `${m.year}-${String(m.month).padStart(2, "0")}`;

type Line = { lineId: string; productId: string; productName: string; quantity: number; unitPrice: number; subtotal: number; cost?: number };
function deliveredOrder(id: string, day: number, monthsBack: number, lines: Line[], paid?: OrderPayment[]): Order {
  return {
    id, storeId: "s1", customerId: `c_${id}`,
    items: lines,
    deposit: 0, orderStatus: "delivered", paymentStatus: paid ? "paid" : "unpaid",
    createdAt: iso(monthsBack, 1), updatedAt: iso(monthsBack, day),
    deliveries: [{
      id: `d_${id}`, orderId: id, storeId: "s1",
      deliveredAt: iso(monthsBack, day), recordedAt: iso(monthsBack, day), by: "u1",
      lines: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
    }],
  };
}
/** Legacy «Entregado» with NO verifiable date — its impact on any month is
 * UNKNOWN until evidence lands (fixture A's partida pendiente). */
function legacyDelivered(id: string, monthsBack: number, line: Line, promisedDate?: string): Order {
  return {
    id, storeId: "s1", customerId: `c_${id}`,
    items: [line],
    deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid",
    createdAt: iso(monthsBack, 1), updatedAt: iso(monthsBack, 20),
    deliveries: [],
    ...(promisedDate ? { promisedDate } : {}),
  };
}
const expense = (id: string, monthsBack: number, day: number, amount: number, date?: string): LooseExpense => ({
  id, storeId: "s1", amount, date: date ?? iso(monthsBack, day).slice(0, 10), category: "operation", description: `Gasto ${id}`,
  createdAt: iso(monthsBack, day), updatedAt: iso(monthsBack, day),
});
const payment = (orderId: string, id: string, method: "cash" | "transfer", amount: number, date?: string): OrderPayment => ({
  id, orderId, storeId: "s1", method, kind: "payment", amount, ...(date ? { date } : {}), createdAt: "", createdBy: "u1",
});

// ── Fixture A — mes CONCLUIDO no sellado (#903, PO 21-dic): ventas 27000,
// costo acreditado 13000, gastos acreditados 2500 ⇒ subtotal de margen 14000
// y residual aritmético 11500, con UNA partida pendiente de impacto
// desconocido. El resultado definitivo NO se afirma.
const fixtureA = () => {
  const orders = [
    deliveredOrder("fa1", 10, 1, [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 15000, subtotal: 15000, cost: 7000 }]),
    deliveredOrder("fa2", 14, 1, [{ lineId: "l2", productId: "p2", productName: "Aretes", quantity: 1, unitPrice: 12000, subtotal: 12000, cost: 6000 }]),
    legacyDelivered("fa3", 1, { lineId: "l3", productId: "p3", productName: "Pulsera", quantity: 1, unitPrice: 9999, subtotal: 9999, cost: 4000 }),
  ];
  const paymentsByOrder: Record<string, OrderPayment[]> = {
    fa1: [payment("fa1", "pay1", "cash", 15000, iso(1, 12).slice(0, 10))],
    fa2: [payment("fa2", "pay2", "transfer", 12000, iso(1, 15).slice(0, 10))],
  };
  const expenses = [expense("gx1", 1, 20, 2500)];
  return { orders, paymentsByOrder, expenses };
};

// ── Fixture B — mes EN CURSO: ventas 16000, costo acreditado 7200, gastos
// acreditados 1200 ⇒ margen parcial 8800 y residual 7600. Costo, gasto y
// ventas parciales SIMULTÁNEOS + múltiples excepciones (corte sin costo,
// renglón sin costo, gasto ilegible, partida ilegible, cobro sin fecha,
// heredado con promesa).
const fixtureB = () => {
  const orders = [
    deliveredOrder("fb1", 8, 0, [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 8000, subtotal: 8000, cost: 4800 }]),
    deliveredOrder("fb2", 9, 0, [
      { lineId: "l2", productId: "p2", productName: "Aretes", quantity: 1, unitPrice: 4000, subtotal: 4000, cost: 2400 },
      { lineId: "l3", productId: "p3", productName: "Anillo", quantity: 1, unitPrice: 2000, subtotal: 2000 },
    ]),
    legacyDelivered("fb3", 0, { lineId: "l4", productId: "p4", productName: "Pulsera", quantity: 1, unitPrice: 5000, subtotal: 5000 }, iso(0, 28).slice(0, 10)),
    {
      ...deliveredOrder("fb4", 10, 0, [{ lineId: "l5", productId: "p5", productName: "Broche", quantity: 1, unitPrice: 1234, subtotal: 1234, cost: 500 }]),
      deliveries: [{ id: "d_fb4", orderId: "fb4", storeId: "s1", deliveredAt: "fecha-no-interpretable", recordedAt: iso(0, 10), by: "u1", lines: [{ productId: "p5", quantity: 1 }] }],
    },
  ];
  const paymentsByOrder: Record<string, OrderPayment[]> = {
    fb1: [payment("fb1", "payb1", "cash", 3000)], // sin fecha ⇒ fuera del cotejo, NO del resultado
  };
  const expenses = [expense("gy1", 0, 5, 700), expense("gy2", 0, 12, 500), expense("gy3", 0, 15, 300, "?")];
  const pointOperations: PointOperation[] = [{
    id: "cutB", storeId: "s1", pointId: "pointB", kind: "corte", confirmedBy: "u1",
    confirmedAt: iso(0, 10), effectiveDate: iso(0, 10).slice(0, 10), status: "pendiente_de_cobro",
    totals: { grossSaleCents: 200000, commissionCents: 0, netCents: 200000, soldCostCents: null,
      pendingCostUnits: 1, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: null, remainingUnits: 0 },
  }];
  return { orders, paymentsByOrder, expenses, pointOperations };
};

beforeEach(() => {
  mocks.activeStore.id = "s1";
  delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
  sessionStorage.removeItem("store-os.close.monthOffset");
  mocks.state.orders = []; mocks.state.expenses = []; mocks.state.pointOperations = []; mocks.state.points = []; mocks.state.products = [];
  mocks.loadOrderPaymentsDocs.mockReset().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, paymentsById[id] ?? []])));
  mocks.loadUndatedPaymentDateConfirmations.mockReset().mockResolvedValue([]);
  mocks.confirmUndatedPaymentDate.mockReset().mockResolvedValue(undefined);
  mocks.loadHistoricalFinancialAdjustments.mockReset().mockResolvedValue([]);
  mocks.loadSettlementCloseEvidence.mockReset().mockResolvedValue(undefined);
  mocks.loadCloseCore.mockReset().mockImplementation(async (storeId: string) => ({
    orders: mocks.state.orders.filter((order) => order.storeId === storeId),
    expenses: mocks.state.expenses.filter((row) => row.storeId === storeId),
    pointOperations: mocks.state.pointOperations.filter((row) => row.storeId === storeId),
    purchases: [], products: [], customers: [], points: mocks.state.points,
  }));
  mocks.loadLatestClose.mockReset().mockResolvedValue(null);
  mocks.loadCloseAdjustmentsForStore.mockReset().mockResolvedValue([]);
  mocks.loadAdoptedCostBases.mockReset().mockResolvedValue([]);
  mocks.adoptCostBase.mockReset().mockImplementation(async (base: unknown) => base);
  mocks.loadCloseReconciliation.mockReset().mockResolvedValue(null);
  mocks.loadStoreProfitDistributions.mockReset().mockResolvedValue([]);
  mocks.saveCloseReconciliation.mockReset().mockImplementation(async (doc_: unknown) => doc_);
  mocks.saveStatementImport.mockReset().mockImplementation(async (doc_: unknown) => doc_);
  mocks.watchCloseEvidence.mockReset().mockImplementation(() => () => {});
  mocks.authorizeMonthlyClose.mockReset();
});
afterEach(cleanup);

// The payments map each fixture installs (read by the default mock above).
let paymentsById: Record<string, OrderPayment[]> = {};

function installFixture(data: ReturnType<typeof fixtureA> | ReturnType<typeof fixtureB>) {
  mocks.state.orders = data.orders;
  mocks.state.expenses = data.expenses;
  mocks.state.pointOperations = "pointOperations" in data ? data.pointOperations : [];
  paymentsById = data.paymentsByOrder;
}

describe("#903/#880 — oráculo de importes (literal, calculado a mano)", () => {
  it("fixture A: 27000/13000/2500 acreditados, margen 14000 y residual 11500 como subtotales, partida de impacto desconocido", () => {
    const data = fixtureA();
    const close = monthlyClose({ storeId: "s1", month: monthKey(-1), orders: data.orders, paymentsByOrder: data.paymentsByOrder, expenses: data.expenses });
    // A mano: 15000 + 12000 = 27000; 7000 + 6000 = 13000; gasto 2500.
    expect(close.salesCents).toBe(2_700_000);
    expect(close.costCents).toBe(1_300_000);
    expect(close.expensesCents).toBe(250_000);
    expect(close.grossMarginCents).toBe(1_400_000); // 27000 − 13000
    expect(close.operatingResultCents).toBe(1_150_000); // 14000 − 2500 (residual aritmético)
    // La partida pendiente (fa3, entregado sin fecha) queda VISIBLE y fuera de todo total.
    expect(close.coverage.deliveredWithoutDate.map((row) => row.orderId)).toEqual(["fa3"]);
    expect(close.coverage.complete).toBe(false);
    // Cobros por medio, a centavos: 15000 efectivo + 12000 transferencia.
    expect(close.collectionsByMedium).toMatchObject({ cashCents: 1_500_000, transferCents: 1_200_000, undatedCents: 0 });
    expect(close.salesByChannel.reduce((sum, ch) => sum + ch.totalCents, 0)).toBe(close.salesCents);
    expect(close.details.sales.reduce((sum, row) => sum + row.amountCents, 0)).toBe(close.salesCents);
    expect(close.details.costs.reduce((sum, row) => sum - row.amountCents, 0)).toBe(close.costCents);
  });

  it("fixture B: 16000/7200/1200 acreditados, margen parcial 8800, residual 7600, con costos/gastos/ventas parciales simultáneos", () => {
    const data = fixtureB();
    const close = monthlyClose({ storeId: "s1", month: monthKey(0), orders: data.orders, paymentsByOrder: data.paymentsByOrder, expenses: data.expenses, pointOperations: data.pointOperations, points: [{ id: "pointB", name: "Mostrador" }] });
    // A mano: 8000 + 4000 + 2000 + corte 2000 = 16000; costo 4800 + 2400 = 7200
    // (el anillo y el corte siguen sin costo); gastos 700 + 500 = 1200 (el
    // gasto ilegible queda fuera). La partida ilegible (fb4) no entra.
    expect(close.salesCents).toBe(1_600_000);
    expect(close.costCents).toBe(720_000);
    expect(close.expensesCents).toBe(120_000);
    expect(close.grossMarginCents).toBe(880_000);
    expect(close.operatingResultCents).toBe(760_000);
    expect(close.costCoverage.partialByMissingCost).toBe(true);
    expect(close.coverage.linesWithoutCost.length).toBe(1); // anillo fb2
    expect(close.coverage.pointCortesWithoutCost.some((gap) => gap.field === "soldCostCents")).toBe(true);
    expect(close.coverage.unreadableExpenses.length).toBe(1); // gy3 "?"
    expect(close.coverage.unreadableData.length).toBe(1); // fb4 fecha rota
    expect(close.coverage.unconfirmedCollections.length).toBe(1); // payb1 sin fecha
    expect(close.coverage.deliveredWithoutDate.map((row) => row.orderId)).toEqual(["fb3"]);
    // El heredado con promesa se lee APARTE, nunca contado.
    expect(close.estimatedLegacyDeliveries.salesCents).toBe(500_000);
    expect(close.estimatedLegacyDeliveries.costCents).toBe(null);
    expect(close.salesByChannel.map((ch) => ch.totalCents)).toEqual([1_400_000, 200_000]);
  });
});

describe("#903/#880 — composición en pantalla", () => {
  it("fixture A (concluido no sellado): subtotal aritmético visible, resultado NO afirmado, encabezado de mes concluido", async () => {
    installFixture(fixtureA());
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    // Encabezados distintos: mes concluido ≠ mes en curso.
    await screen.findByText("Mes concluido · Cierre no autorizado");
    expect(screen.getByText("CIERRE POR PREPARAR")).toBeTruthy();
    // Lo acreditado, con jerarquía Sankey y canales.
    for (const token of ["$27,000.00", "Pedidos entregados", "−$13,000.00", "$14,000.00", "−$2,500.00"]) {
      await waitFor(() => expect(screen.getAllByText(token).length).toBeGreaterThan(0));
    }
    // El subtotal se DISTINGUE de lo acreditado; el residual es aritmético.
    expect(screen.getByText("Subtotal aritmético")).toBeTruthy();
    expect(screen.getByText("Residual aritmético · $11,500.00")).toBeTruthy();
    // El resultado definitivo queda indeterminado, con motivo y vía al origen.
    expect(screen.getAllByText("Sin determinar").length).toBeGreaterThan(0);
    expect(screen.getByText("Partidas pendientes de acreditar")).toBeTruthy();
    expect(screen.getByText(/1 pedido entregado sin fecha verificable/)).toBeTruthy();
    expect(screen.queryByText("RESULTADO OPERATIVO ESTIMADO")).toBeNull();
    // Geometría honesta: banda de margen (subtotales acreditados), sin banda
    // de resultado, sin nodo de altura cero.
    expect(document.querySelector(".financial-flow g.flow-margin")).toBeTruthy();
    expect(document.querySelector(".financial-flow g.flow-result")).toBeNull();
    expect(document.querySelectorAll(".financial-flow rect[height='0'], .financial-flow rect[width='0']")).toHaveLength(0);
    // Cobros separados de la utilidad, por medio.
    expect(screen.getByText("Cobros del mes")).toBeTruthy();
    expect(screen.getByText(/No se suman a la ganancia/i)).toBeTruthy();
  });

  it("fixture B (en curso): margen PARCIAL y residual parcial, múltiples excepciones sin propagarse a conceptos independientes", async () => {
    mocks.activeStore.ownerUid = "fixture_owner";
    mocks.draftOwnerId = "fixture_owner";
    installFixture(fixtureB());
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("AVANCE DEL MES");
    expect(screen.getByText(/Periodo en curso · Corte al/)).toBeTruthy();
    for (const token of ["$16,000.00", "−$7,200.00", "$8,800.00", "−$1,200.00"]) {
      await waitFor(() => expect(screen.getAllByText(token).length).toBeGreaterThan(0));
    }
    expect(screen.getByText("Parcial")).toBeTruthy();
    expect(screen.getAllByText("Residual parcial · $7,600.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Sin determinar").length).toBeGreaterThan(0);
    expect(screen.getByText("Falta acreditar costos")).toBeTruthy();
    // Cada excepción por causa, con acceso al registro exacto.
    expect(screen.getByText(/producto vendido sin costo conocido/)).toBeTruthy();
    expect(screen.getByText(/gasto con fecha no interpretable/)).toBeTruthy();
    expect(screen.getByText(/pedido con datos no interpretables/)).toBeTruthy();
    expect(screen.getByText(/1 cobro conserva su importe/i)).toBeTruthy();
    // El cobro sin fecha (independiente) no es el que indetermina el
    // resultado: el motivo apunta al costo, no al cobro.
    expect(screen.queryByText("Falta acreditar gastos")).toBeNull();
    // El heredado con promesa se lee aparte del resultado.
    expect(screen.getByText(/IMPACTO ESTIMADO DE PEDIDOS HEREDADOS/i)).toBeTruthy();
    expect(document.querySelectorAll(".financial-flow rect[height='0'], .financial-flow rect[width='0']")).toHaveLength(0);
  });

  it("independencia: un cobro sin fecha NO indetermina el resultado (no se propaga la incertidumbre)", async () => {
    const order = deliveredOrder("ic1", 10, 0, [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }]);
    mocks.state.orders = [order];
    paymentsById = { ic1: [payment("ic1", "pay1", "cash", 350)] }; // sin fecha
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // La composición muestra el resultado ($300 = 500 − 200): el cobro no
    // participa en la fórmula y su pendiente vive en cobros.
    await waitFor(() => expect(screen.getAllByText("$300.00").length).toBeGreaterThan(0));
    expect(screen.getAllByText("$300.00").some((node) => !!node.closest(".flow-result"))).toBe(true);
    expect(screen.queryByText("Sin determinar")).toBeNull();
    expect(screen.getByText(/1 cobro conserva su importe/i)).toBeTruthy();
    expect(screen.getByText(/Cobros «Fecha por confirmar»/)).toBeTruthy();
  });

  it("dependencia genuina: el corte sin costo como ÚNICO costo indetermina margen y resultado", async () => {
    mocks.state.orders = [];
    mocks.state.pointOperations = [{
      id: "cutX", storeId: "s1", pointId: "pointX", kind: "corte", confirmedBy: "u1",
      confirmedAt: iso(0, 10), effectiveDate: iso(0, 10).slice(0, 10), status: "pendiente_de_cobro",
      totals: { grossSaleCents: 400000, commissionCents: 0, netCents: 400000, soldCostCents: null,
        pendingCostUnits: 1, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: null, remainingUnits: 0 },
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // Sin NINGÚN costo acreditado el margen no es legible: Pendiente, guía sin
    // magnitud, y el gasto conocido se conserva sin cinta flotante.
    await screen.findByText("Sin determinar");
    expect(screen.getAllByText("Pendiente").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Costo de venta · Pendiente" })).toBeTruthy();
    expect(document.querySelector(".financial-flow g.flow-margin")).toBeNull();
    expect(document.querySelector(".financial-flow g.flow-expenses")).toBeNull();
    expect(document.querySelectorAll(".financial-flow rect[height='0'], .financial-flow rect[width='0']")).toHaveLength(0);
  });

  it("pérdida: importes firmados, sin flujo ficticio", async () => {
    mocks.state.orders = [deliveredOrder("lx1", 10, 0, [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500, cost: 800 }])];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("PÉRDIDA OPERATIVA ESTIMADA");
    expect(screen.getByText("−$300.00")).toBeTruthy();
    expect(document.querySelector(".financial-flow")).toBeNull();
  });

  it("cero conocido: mes sin actividad muestra ceros, distinguible de error y desconocido", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Todavía no hay entregas verificadas en este periodo/);
    expect(screen.getAllByText("$0.00").length).toBeGreaterThan(0);
  });

  it("sellado: la versión autorizada gobierna, sin enlaces vivos", async () => {
    installFixture(fixtureA());
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "sealed", storeId: "s1", period: periodKeyOf(monthKey(-1)), version: 3,
      authorizedByUid: "owner", authorizedAt: iso(1, 28), coverageComplete: true,
      totals: { salesCents: 2_700_000, costCents: 1_300_000, grossMarginCents: 1_400_000, expensesCents: 250_000, operatingResultCents: 1_150_000, collectionsCents: 2_700_000 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText("RESULTADO OPERATIVO AUTORIZADO");
    expect(screen.getByText(/versión 3/)).toBeTruthy();
    expect(document.querySelector(".financial-flow button")).toBeNull();
    expect(screen.getAllByText("$11,500.00").length).toBeGreaterThan(0);
  });

  it("conciliado: periodo concluido con cotejo exacto se lee como conciliado, no como avance", async () => {
    mocks.activeStore.ownerUid = "fixture_owner";
    mocks.draftOwnerId = "fixture_owner";
    const order = deliveredOrder("rc1", 10, 1, [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }]);
    const payments = { rc1: [payment("rc1", "pay1", "cash", 350, iso(1, 12).slice(0, 10))] };
    mocks.state.orders = [order];
    paymentsById = payments;
    const close = monthlyClose({ storeId: "s1", month: monthKey(-1), orders: [order], paymentsByOrder: payments, expenses: [] });
    mocks.loadCloseReconciliation.mockReset().mockResolvedValue({
      id: "recon", storeId: "s1", period: periodKeyOf(monthKey(-1)), revision: 2,
      observed: { cashCents: 35_000, transferCents: 0 }, sourceFingerprint: collectionsSourcesFingerprint(close),
      updatedBy: "owner", updatedAt: iso(1, 27),
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText("RESULTADO OPERATIVO CONCILIADO");
    expect(screen.getByText(/Guardada · revisión 2/)).toBeTruthy();
  });

  it("error de lectura: indisponibilidad explícita, sin falso cero", async () => {
    mocks.loadCloseCore.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Información no disponible");
    expect(screen.getByText(/No se pudieron verificar todas las fuentes financieras/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reintentar fuentes" })).toBeTruthy();
  });
});
