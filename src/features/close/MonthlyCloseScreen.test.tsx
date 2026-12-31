// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { MonthlyCloseScreen } from "./MonthlyCloseScreen";
import type { LooseExpense, Order, OrderPayment, PointOperation, PointOfSale, Product } from "../../types";
import { monthlyClose } from "../../lib/monthlyClose";
import { collectionsSourcesFingerprint } from "../../lib/closeAuthorization";
import { markNavigatingFromPanel, resetCostPanelForTests } from "./costBreakdownRestore";

// #129 stage: the read-only preview renders the monthly close from the store's
// own data — the $500/$150/$350 contract case must read correctly on screen.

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
  // #866 QA: inert by default — cases replace it to capture the callback.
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
  // #866 QA: delegates at CALL time so individual cases can replace
  // mocks.watchCloseEvidence to capture the external-change callback.
  watchCloseEvidence: (...args: Parameters<NonNullable<typeof mocks.watchCloseEvidence>>) =>
    mocks.watchCloseEvidence(...args),
}));

// The CURRENT CDMX month is dynamic; fixtures are built relative to it so the
// suite never breaks at a month boundary. Contract case: delivery THIS month
// ($500 / cost $200), anticipo LAST month ($150), saldo THIS month ($350).
function currentMonthIso(day: number, hourUtc = 12): string {
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
  const [year, month] = now.split("-").map(Number);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hourUtc).padStart(2, "0")}:00:00.000Z`;
}

function previousMonthKey(): string {
  const [year, month] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date()).split("-").map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}

const contractOrder: Order = {
  id: "o1",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
  deposit: 0,
  orderStatus: "delivered",
  paymentStatus: "paid",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deliveries: [{
    id: "d1", orderId: "o1", storeId: "s1",
    deliveredAt: currentMonthIso(10), recordedAt: currentMonthIso(10), by: "u1",
    lines: [{ productId: "p1", quantity: 1 }],
  }],
};

const payments: Record<string, OrderPayment[]> = {
  o1: [
    { id: "pay_now", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 350, date: currentMonthIso(20).slice(0, 10), createdAt: "", createdBy: "u1" },
  ],
};

beforeEach(() => {
  // #990: the tabbed breakdown keeps session state in a module map; every
  // test starts without inherited searches, tabs or panel flags.
  resetCostPanelForTests();
  mocks.activeStore.id = "s1";
  delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
  // #629: the reviewed month persists across the round trip (sessionStorage);
  // tests must start from the CURRENT month every time.
  sessionStorage.removeItem("store-os.close.monthOffset");
  mocks.state.orders = [contractOrder];
  mocks.state.expenses = [];
  mocks.state.pointOperations = [];
  mocks.state.points = [];
  mocks.state.products = [];
  mocks.loadOrderPaymentsDocs.mockReset().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, payments[id] ?? []])));
  mocks.loadUndatedPaymentDateConfirmations.mockReset().mockResolvedValue([]);
  mocks.confirmUndatedPaymentDate.mockReset().mockResolvedValue(undefined);
  mocks.loadHistoricalFinancialAdjustments.mockReset().mockResolvedValue([]);
  mocks.loadSettlementCloseEvidence.mockReset().mockResolvedValue(undefined);
  mocks.loadCloseCore.mockReset().mockImplementation(async (storeId: string) => ({
    orders: mocks.state.orders.filter((order) => order.storeId === storeId),
    expenses: mocks.state.expenses.filter((expense) => expense.storeId === storeId),
    pointOperations: mocks.state.pointOperations.filter((operation) => operation.storeId === storeId),
    points: mocks.state.points.filter((point) => point.storeId === storeId),
    products: mocks.state.products.filter((product) => product.storeId === storeId),
  }));
  mocks.loadLatestClose.mockReset().mockResolvedValue(null);
  mocks.loadCloseAdjustmentsForStore.mockReset().mockResolvedValue([]);
  mocks.loadAdoptedCostBases.mockReset().mockResolvedValue([]);
  mocks.adoptCostBase.mockReset().mockImplementation(async (base: unknown) => base);
  mocks.saveStatementImport.mockReset().mockImplementation(async (doc_: unknown) => doc_);
  mocks.loadCloseReconciliation.mockReset().mockResolvedValue(null);
  mocks.loadStoreProfitDistributions.mockReset().mockResolvedValue([]);
  mocks.saveCloseReconciliation.mockReset().mockImplementation(async (doc_: unknown) => doc_),
  mocks.watchCloseEvidence.mockReset().mockReturnValue(() => {});
  mocks.authorizeMonthlyClose.mockReset().mockResolvedValue({ id: "x", version: 1 });
});

describe("MonthlyCloseScreen (vista previa, solo lectura)", () => {
  it.each(["consulta", "incompleto", "error", "edición"])("#911 conserva columnas de consulta en %s", async (mode) => {
    if (mode === "edición") mocks.activeStore.ownerUid = "u_owner";
    if (mode === "incompleto") mocks.state.orders = [{ ...contractOrder, items: [{ ...contractOrder.items[0], cost: undefined }] }];
    if (mode === "error") mocks.loadCloseCore.mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(mode === "error" ? /No se pudieron verificar todas las fuentes financieras/i
      : "RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    const collections = screen.getByRole("region", { name: "Cobros y conciliación" });
    const layout = collections.parentElement!;
    expect(layout.children).toHaveLength(2);
    expect(layout).toHaveClass("grid", "lg:grid-cols-2");
    expect(layout).not.toHaveClass("grid-cols-2");
    if (mode === "edición") {
      fireEvent.click(screen.getByRole("button", { name: "Revisar conciliación" }));
      expect(layout).not.toHaveClass("lg:grid-cols-2");
      fireEvent.click(screen.getByRole("button", { name: "Ocultar captura" }));
      expect(layout).toHaveClass("lg:grid-cols-2");
    } else {
      expect(screen.queryByRole("button", { name: "Revisar conciliación" })).toBeNull();
    }
  });

  it("comunica la liquidación total como reconocimiento y no la fecha de entrega", async () => {
    const currentMonth = currentMonthIso(1).slice(0, 7);
    mocks.state.orders = [contractOrder, {
      ...contractOrder,
      id: "legacy-undated-delivery",
      orderStatus: "delivered",
      deliveries: undefined,
      promisedDate: `${currentMonth}-10`,
    }];
    mocks.loadSettlementCloseEvidence.mockResolvedValue({
      startsIn: currentMonth,
      orders: {},
      retainedCosts: {},
      expenses: {},
    });

    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    expect(await screen.findByText("Ventas de pedidos liquidados y puntos")).toBeTruthy();
    expect(screen.queryByText("Ventas de productos entregados")).toBeNull();
    expect(screen.queryByText(/Todavía no hay entregas verificadas en este periodo/)).toBeNull();
    expect(screen.getByText(/ventas reconocidas al liquidar totalmente el pedido/)).toBeTruthy();
    expect(screen.getByText("REFERENCIA ESTIMADA DE PEDIDOS HEREDADOS")).toBeTruthy();
    openHelp("Ayuda: pedidos heredados");
    expect(screen.getByText(/no se reconoce como venta ni determina el mes comercial/)).toBeTruthy();
    expect(screen.queryByText(/la venta cuenta al entregarse|ventas al confirmar entrega/i)).toBeNull();
  });

  it("muestra el cierre del mes vigente con el caso del contrato", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    // Venta $500 / costo −$200 (con signo, contrato #455) / margen $300 / cobros $350.
    expect(screen.getByText("$500.00")).toBeTruthy();
    expect(screen.getByText("−$200.00")).toBeTruthy();
    // Margen y resultado comparten $300 (gastos 0): una cifra en cada nodo, sin duplicar el resultado.
    expect(screen.getAllByText("$300.00").length).toBe(2);
    expect(screen.getAllByText("$350.00").length).toBeGreaterThanOrEqual(1); // cifra + grupo de origen
    // Cobros como sección independiente con su chip y su párrafo siempre visible.
    expect(screen.getByText(/Por fecha de cobro, incluidos los anticipos/)).toBeTruthy();
    expect(screen.queryByText(/No se suman a la ganancia/i)).toBeNull();
    // #968 UX: el héroe ofrece la acción (cerrar), no un candado.
    expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy();
    expect(screen.getByText(/Cierra el mes y este monto queda autorizado para reparto/)).toBeTruthy();
    expect(screen.getByText(/Vista preliminar del mes en curso/)).toBeTruthy();
    openHelp("Ayuda: cómo leer este resultado");
    expect(screen.getByText(/Cerrar fija esta cifra como base del reparto/)).toBeTruthy();
  });

  it("si falla la carga de cobros, lo explica y marca los cobros como no disponibles (nunca $0 engañoso)", async () => {
    mocks.loadOrderPaymentsDocs.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    expect(await screen.findByText(/No se pudieron cargar los cobros/i)).toBeTruthy();
    // La sección de cobros dice «no disponibles» (no un $0.00 engañoso).
    const cobrosCard = screen.getByText(/Cobros del mes/).closest("div[class*='rounded']") ?? screen.getByText(/Cobros del mes/).parentElement;
    expect(cobrosCard?.textContent).toContain("no disponibles");
    // Las ventas no dependen de los cobros: siguen mostrándose.
    expect(screen.getByText("$500.00")).toBeTruthy();
  });

  it("una falla de cobros impide cerrar como integro un mes ya terminado", async () => {
    mocks.loadOrderPaymentsDocs.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/No se pudieron cargar los cobros/i);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/No se pudieron verificar los cobros del periodo/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /^Cerrar / })).toBeNull();
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
  });

  it("una falla al cargar ajustes también impide cerrar como integro", async () => {
    mocks.loadCloseAdjustmentsForStore.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/No se pudieron verificar los ajustes pendientes/i);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/No se pudieron verificar las correcciones pendientes del periodo/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /^Cerrar / })).toBeNull();
  });

  it("navega al mes anterior y muestra el anticipo cobrado allí", async () => {
    // Anticipo del mes anterior + entrega de este mes (el contrato).
    const prevIso = currentMonthIso(1);
    const prev = new Date(new Date(prevIso).getTime() - 15 * 24 * 60 * 60 * 1000);
    const prevDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(prev);
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [
        { id: "pay_prev", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 150, date: prevDate, createdAt: "", createdBy: "u1" },
      ],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getAllByText("$150.00").length).toBeGreaterThanOrEqual(1)); // cobros del mes anterior (cifra + grupo)
    expect(screen.queryByText("$500.00")).toBeNull(); // sin ventas allá
  });

  it("la cobertura incompleta queda a la vista y avisa que no habilita cierre", async () => {
    // Dos huecos: un entregado legado sin evidencia y una entrega con fecha
    // cuya línea no conoce el costo.
    mocks.state.orders = [
      { ...contractOrder, id: "o_legacy", deliveries: undefined },
      { ...contractOrder, id: "o_nocost", items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }] },
    ];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Preparación del periodo")).toBeTruthy());
    // Agrupados por causa con conteo — no feeds de identificadores.
    expect(screen.getByText(/1 pedido entregado sin fecha verificable/)).toBeTruthy();
    expect(screen.queryByText("Preparación para cierre")).toBeNull();
    expect(screen.getByText(/producto vendido sin costo conocido/)).toBeTruthy();
    expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy();
    expect(screen.queryByText("En revisión")).toBeNull();
    // #457: cada causa abre su COLA en la misma tarea (botón «Revisar»).
    const revisarPedidos = screen.getByRole("button", { name: "Revisar pedidos" });
    fireEvent.click(revisarPedidos);
    expect(screen.getByText("Pedidos entregados sin fecha")).toBeTruthy();
    expect(screen.getByText(/por revisar/)).toBeTruthy();
    expect(screen.getByText(/1 pedido entregado sin fecha verificable/)).toBeTruthy();
  });
});

describe("#129 r2 — devoluciones de revisión", () => {
  const NOW = "2026-11-14T10:00:00.000Z";
  const baseOrder = (id: string, extra: Partial<Order> = {}): Order => ({
    id, storeId: "s1", customerId: "c1",
    items: [{ lineId: "L1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 100 }],
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid",
    createdAt: NOW, updatedAt: NOW, ...extra,
  });
  const paidBeforeDelivery = baseOrder("o_paid", { paymentsReceivedCents: 20000, paymentStatus: "partial" });
  // #636: el cobro cae «durante el mes en curso» que mira la pantalla —
  // derivado del calendario real para no clavar noviembre.
  const pay = (id: string, amount: number) => ({ id, orderId: "o_paid", storeId: "s1", date: currentMonthIso(5).slice(0, 10), method: "cash", kind: "payment", amount, createdAt: NOW, createdBy: "u1" });

  it("un abono registrado antes de la entrega (sin entregas ni anticipo) SÍ entra en Cobros del mes", async () => {
    mocks.state.orders = [paidBeforeDelivery];
    mocks.loadOrderPaymentsDocs.mockClear().mockResolvedValue({ o_paid: [pay("pay_before", 200)] });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cobros del mes/)).toBeTruthy());
    expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalledWith(["o_paid"], true);
    await waitFor(() => expect(screen.getAllByText("$200.00").length).toBeGreaterThanOrEqual(1));
  });

  it("fecha de entrega corrupta degrada la fila sin tumbar la vista (monto NaN se coerce vía orderItems)", async () => {
    const bad = baseOrder("o_bad", {
      orderStatus: "delivered",
      items: [{ lineId: "L1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: Number.NaN, subtotal: 0 }],
      deliveries: [{ id: "d1", orderId: "o_bad", storeId: "s1", deliveredAt: "fecha-rota", recordedAt: NOW, by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
      paymentsReceivedCents: 15000,
    });
    mocks.state.orders = [bad];
    mocks.loadOrderPaymentsDocs.mockClear().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, []])));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    // La vista sigue viva; la causa dañada queda agrupada y contada.
    expect(screen.getByText(/1 pedido con datos no interpretables/)).toBeTruthy();
    expect(screen.getByRole("button", {name:"Revisar evidencia"})).toBeTruthy();
  });

  it("suministro consumido con fecha no interpretable deja el cierre vivo y visible", async () => {
    mocks.state.expenses = [{
      id: "sup_consumido", storeId: "s1", amount: 341,
      date: new Date("2026-12-01T12:00:00.000Z"), category: "supplies",
      supply: { quantityInitial: 600, consumptions: [{ id: "c1", at: NOW, by: "u1", quantity: 1, orderId: "o1" }] },
      createdAt: NOW, updatedAt: NOW,
    } as unknown as LooseExpense];
    mocks.state.orders = [{
      ...contractOrder,
      saleExpenses: [{ id: "sup_c1", at: NOW, by: "u1", amountCents: 57, description: "Bolsa", expenseId: "sup_consumido", supplyConsumptionId: "c1" }],
    }];
    mocks.loadOrderPaymentsDocs.mockClear().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, []])));

    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    await screen.findByText(/1 gasto con fecha no interpretable/);
    expect(screen.getByRole("button", {name:/Ventas de productos entregados/})).toBeTruthy();
    fireEvent.click(screen.getByText("Ver gastos"));
    expect(screen.getByRole("dialog")).toHaveTextContent("#SUP_CO");
    expect(screen.getByRole("dialog")).toHaveTextContent("$341.00");
    expect(screen.queryByText("En revisión")).toBeNull();
  });

  it("pieza entregada cuya línea ya no existe queda VISIBLE en cobertura", async () => {
    const staleLine = baseOrder("o_stale", {
      orderStatus: "delivered",
      items: [],
      deliveries: [{ id: "d1", orderId: "o_stale", storeId: "s1", deliveredAt: currentMonthIso(5).slice(0, 10), recordedAt: NOW, by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    });
    mocks.state.orders = [staleLine];
    mocks.loadOrderPaymentsDocs.mockClear().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, []])));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Preparación del periodo")).toBeTruthy());
    // La pieza queda a la vista como fila agrupada con su conteo.
    expect(screen.getByText(/1 pieza entregada que ya no está en el pedido/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", {name:"Revisar evidencia"}));
    expect(screen.getByText(/la evidencia de entrega se conserva/i)).toBeTruthy();
  });
});

describe("#455 estados del contrato", () => {
  it("resultado negativo: el héroe dice PÉRDIDA OPERATIVA ESTIMADA, sin verde", async () => {
    // Venta $300 con costo $500 → resultado −$200.
    const losing: Order = {
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 500 }],
    };
    mocks.state.orders = [losing];
    mocks.loadOrderPaymentsDocs.mockClear().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, []])));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy());
    expect(screen.getByText("−$200.00")).toBeTruthy();
  });

  it("el héroe usa el signo del importe sellado aunque el recálculo tenga signo opuesto", async () => {
    const losingRecalculation: Order = {
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 500 }],
    };
    mocks.state.orders = [losingRecalculation];
    mocks.loadLatestClose.mockImplementation(async (storeId, period) => ({
      id: `${storeId}__${period}__v1`, storeId, period, version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 50000, costCents: 0, expensesCents: 0, operatingResultCents: 50000, collectionsCents: 0 },
    }));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("RESULTADO OPERATIVO AUTORIZADO")).toBeTruthy());
    const heroAmount = screen.getByText("Resultado sellado").parentElement!.querySelector("strong")!;
    expect(heroAmount).toHaveTextContent("$500.00");
    expect(heroAmount.className).toContain("text-success");
    expect(screen.getByText("Cobros sellados").parentElement?.textContent).toContain("$0.00");
    expect(screen.queryByText("Conciliación de cobros")).toBeNull();
  });

  it("oculta el monto del héroe si falla la lectura del sello y la estimación es incompleta", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    mocks.loadLatestClose.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    // Composition with #629: the failure notice may appear both as the
    // sources alert card and as a preparation impediment bullet.
    await waitFor(() => expect(screen.getAllByText(/No se pudieron verificar todas las fuentes financieras/i).length).toBeGreaterThan(0));
    const unavailable = screen.getByText("RESULTADO NO DISPONIBLE");
    const heroCard = unavailable.parentElement?.parentElement;
    expect(heroCard?.querySelector("p.tnum")?.textContent).toBe("—");
    expect(heroCard?.querySelector(".text-success, .text-danger")).toBeNull();
    expect(screen.queryByText("Estimación incompleta")).toBeNull();
    expect(screen.getByText("No se mostró el resultado porque no se pudo verificar la versión sellada.")).toBeTruthy();
  });

  it.each([
    ["cobertura incompleta", false, {}],
    ["falta un total obligatorio", true, { salesCents: 50000, costCents: 0, expensesCents: 0, operatingResultCents: 50000 }],
    ["centavos no enteros", true, { salesCents: 50000, costCents: 0.5, expensesCents: 0, operatingResultCents: 49999.5, collectionsCents: 0 }],
    ["resultado no reconciliado", true, { salesCents: 50000, costCents: 0, expensesCents: 0, operatingResultCents: 49000, collectionsCents: 0 }],
  ])("no presenta como sellado un snapshot con %s", async (_reason, coverageComplete, totals) => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    mocks.loadLatestClose.mockResolvedValue({
      id: "s1__2026-12__v1", storeId: "s1", period: "2026-12", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
      coverageComplete, totals,
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("RESULTADO NO DISPONIBLE")).toBeTruthy());
    expect(screen.queryByLabelText("Distribución de las ventas en pesos mexicanos")).toBeNull();
    const hero = screen.getByText("RESULTADO NO DISPONIBLE").parentElement?.parentElement;
    expect(hero?.querySelector("p.tnum")?.textContent).toBe("—");
    expect(hero?.querySelector(".text-success, .text-danger")).toBeNull();
    expect(screen.getByText("No se mostró el resultado porque la versión sellada está incompleta.")).toBeTruthy();
    expect(screen.getByText("Cierre anterior incompleto")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ir a reparto de utilidades" })).toBeNull();
    const incompleteClose = screen.getByText("Cierre anterior incompleto").parentElement;
    expect(incompleteClose?.querySelector(".tnum")).toBeNull();
  });

  it("sin pendientes: estado sobrio, sin contenedor de advertencia vacío", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(await screen.findByRole("button", { name: "Ver validaciones" }));
    expect(screen.getByText(/Sin pendientes detectados para este periodo/)).toBeTruthy();
    expect(screen.queryByText(/Hay información pendiente/)).toBeNull();
  });
});

// #865: policy detail lives in contextual help — open it by keyboard focus.
function openHelp(label: string): void {
  fireEvent.focus(screen.getByRole("button", { name: label }));
}

describe("#456 — drilldowns trazables", () => {
  it("resume el cotejo sin formulario y separa el subtotal filtrado de la suma íntegra", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    expect(screen.queryByLabelText("Observado (efectivo)")).toBeNull();
    expect(screen.getByRole("button", { name: "Revisar conciliación" })).toBeTruthy();
    fireEvent.click(screen.getByText("Resultado operativo"));
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "sin coincidencias" } });
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("0.00");
    expect(screen.getByText("Suma del detalle")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Movimientos" })).toBeTruthy();
  });

  it("clic en Ventas abre el desglose del concepto con la fila trazable y la suma que cuadra", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Ventas de productos entregados.*500[.]00/ }));
    expect(screen.getByRole("dialog", { name: "Ventas reconocidas" })).toHaveTextContent("$500.00");
    expect(screen.getByText("#O1")).toBeTruthy();
    expect(screen.getByText(/Venta entregada · Aro/)).toBeTruthy();
    expect(screen.getByText(/1 venta — cuadra con la cifra del panel/)).toBeTruthy();
    // Búsqueda por folio encuentra la fila; por texto ajeno la vacía.
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "#O1" } });
    expect(screen.getByText("#O1")).toBeTruthy();
    expect(screen.getByText(/Venta entregada · Aro/)).toBeTruthy();
  });

  it("clic en Cobros abre el detalle con grupos de origen y los excluidos por verificar", async () => {
    // Un cobro sin fecha: queda fuera del total y listado con causa.
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({
      ...payments,
      o1: [...payments.o1, { id: "no_date", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 90, date: "", createdAt: "", createdBy: "u1" }],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Cobros del mes/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Cobros del mes/ }));
    const sheet = screen.getByRole("dialog", { name: "Cobros" });
    expect(sheet).toHaveTextContent(/Liquidaciones del mes \(1\)/);
    expect(within(sheet).getByText("Suma del detalle").parentElement).toHaveTextContent("$350.00");
    expect(screen.getByText(/1 por verificar/)).toBeTruthy();
    expect(screen.getByText(/Fuera del total/)).toBeTruthy();
    expect(screen.getByText(/sin fecha verificable/)).toBeTruthy();
  });

  it("costo faltante y resultado positivo: resultado con datos registrados, tono neutral (#968)", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const hero = await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    const heroCard = hero.parentElement!.parentElement!;
    expect(heroCard.textContent).toContain("$500.00");
    expect(heroCard.textContent).toContain("Resultado operativo");
  });

  it("costo faltante: el héroe muestra el resultado con datos registrados", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy());
  });

  it("cientes de ventas: todas visibles de una vez, agrupadas, con el total siempre visible", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      id: `o${i}`, storeId: "s1", customerId: "c1",
      items: [{ lineId: `l${i}`, productId: "p1", productName: `Pieza ${i}`, quantity: 1, unitPrice: 100, subtotal: 100, cost: 40 }],
      deposit: 0, orderStatus: "delivered", paymentStatus: "paid", createdAt: "", updatedAt: "",
      deliveries: [{ id: `d${i}`, orderId: `o${i}`, storeId: "s1", deliveredAt: currentMonthIso(10 + (i % 10)), recordedAt: "", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    } as unknown as Order));
    mocks.state.orders = many;
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const ventasRow = await screen.findByRole("button", { name: /Ventas de productos entregados.*12,000[.]00/ });
    fireEvent.click(ventasRow);
    // Sin paginación interna: la lista usa el alto de la hoja y el total reconciliado queda fijo al pie.
    expect(screen.queryByText(/Mostrar más/)).toBeNull();
    expect(screen.getByText(/120 ventas — cuadra con la cifra del panel/)).toBeTruthy();
    expect(screen.getByText("Suma del detalle")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Ver pedido #O\d+$/ })).toHaveLength(120);
  });

  it("#980: Gastos agrupa por naturaleza, muestra concepto humano con folio secundario y abre el gasto de origen", async () => {
    mocks.state.expenses = [
      { id: "exp_abc123", storeId: "s1", amount: 80, date: currentMonthIso(8).slice(0, 10), category: "operation", description: "Cinta navideña", createdAt: "", updatedAt: "" } as unknown as LooseExpense,
      { id: "exp_def456", storeId: "s1", amount: 40, date: currentMonthIso(9).slice(0, 10), category: "supplies", createdAt: "", updatedAt: "" } as unknown as LooseExpense,
    ];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // Esperar el importe (no solo la etiqueta): la etiqueta existe antes de que
    // el core cargue y abrir la hoja en ese instante muestra el cierre vacío.
    fireEvent.click(await screen.findByRole("button", { name: /Gastos operativos.*120[.]00/ }));
    const sheet = screen.getByRole("dialog", { name: "Gastos operativos" });
    // Naturaleza separada: el grupo de caja con su subtotal; sin comisiones
    // retenidas este mes no aparece el grupo (no se inventan grupos vacíos).
    expect(within(sheet).getByText("Gastos de caja")).toBeTruthy();
    expect(within(sheet).queryByText("Comisiones comerciales retenidas")).toBeNull();
    expect(within(sheet).getByText(/2 renglones/)).toBeTruthy();
    // Concepto humano al frente; el folio queda como referencia secundaria.
    expect(within(sheet).getByText("Cinta navideña")).toBeTruthy();
    expect(within(sheet).getByText(/folio #EXP_AB/)).toBeTruthy();
    // Drilldown al registro exacto con el mes del cierre heredado.
    fireEvent.click(within(sheet).getByRole("button", { name: /Ver gasto · Cinta navideña/ }));
    expect(window.location.pathname + window.location.search).toContain(`/productos/gastos?mes=${currentMonthIso(8).slice(0, 7)}&gasto=exp_abc123`);
  });
});

describe("#457 — colas de revisión", () => {
  const withGaps = () => {
    mocks.state.orders = [
      { ...contractOrder, id: "order_d1", deliveries: undefined, orderStatus: "delivered" },
      { ...contractOrder, id: "order_d2", deliveries: undefined, orderStatus: "delivered" },
      { ...contractOrder, id: "order_nc", items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }] },
    ];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({
      order_d1: [], order_d2: [],
      order_nc: [{ id: "nd", orderId: "order_nc", storeId: "s1", date: "", method: "cash", kind: "payment", amount: 170, createdAt: "", createdBy: "u1" }],
    });
  };

  it("la cola de pedidos sin fecha: conteo honesto («por determinar», no un 0 falso), búsqueda y acción por fila", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    fireEvent.click(screen.getByRole("button", { name: "Revisar pedidos" }));
    expect(screen.getByText("Pedidos entregados sin fecha")).toBeTruthy();
    expect(screen.getByText(/2 por revisar/)).toBeTruthy();
    expect(screen.getByText(/2 con periodo por determinar/)).toBeTruthy();
    expect(screen.getByText(/desconocido, no «fuera del mes»/)).toBeTruthy();
    // Cada fila habla humano y lleva su acción al origen.
    expect(screen.getAllByText(/Ver este pedido/).length).toBeGreaterThanOrEqual(2); // deep link
    fireEvent.change(screen.getByLabelText(/Buscar por folio, clienta o producto/), { target: { value: "zzz-ajeno" } });
    expect(screen.getByText(/Sin registros con esos criterios/)).toBeTruthy();
  });

  it("la cola de cobros sin fecha ahora SÍ se abre (antes quedaba informativa)", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    expect(screen.getByRole("heading", { name: "Cobros sin periodo confirmado" })).toBeTruthy();
    const preparationCard = screen.getByRole("heading", { name: "Preparación del periodo" }).parentElement;
    expect(preparationCard).toBeTruthy();
    expect(within(preparationCard as HTMLElement).queryByText(/cobro sin fecha/i)).toBeNull();
    // La fila de cobros es la segunda causa con botón Revisar.
    fireEvent.click(screen.getByRole("button", { name: "Revisar cobros" }));
    expect(screen.getByText("Cobros sin fecha")).toBeTruthy();
    expect(screen.getByText(/Cobro sin fecha verificable/)).toBeTruthy();
    expect(screen.getAllByText(/\$170\.00/).length).toBeGreaterThanOrEqual(1); // fila de la cola
  });

  it("mantiene la restricción por cobro sin fecha sin atribuirla al mes revisado", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    expect(screen.getByRole("heading", { name: "Cobros sin periodo confirmado" }).parentElement?.textContent).toMatch(/No se asignan a ningún periodo hasta contar con evidencia verificable/);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText("Información que requiere revisión");
    expect(screen.getByRole("heading", { name: "Cobros sin periodo confirmado" })).toBeTruthy();
    expect(screen.queryByText(/podrían pertenecer a/)).toBeNull();
  });

  it("la cola de costo muestra producto y piezas, con acción «Ver este pedido»", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    fireEvent.click(screen.getByRole("button", { name: "Revisar costo" }));
    expect(screen.getByText("Productos sin costo")).toBeTruthy();
    expect(screen.getByText(/Aro ×1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ver este pedido" })).toBeTruthy();
  });
});

describe("#458 — cierre oficial", () => {
  it("mes en curso: muestra preparación al día y no habilita el cierre oficial", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Periodo en curso/)).toBeTruthy());
    expect(screen.getByText("Preparación para cierre")).toBeTruthy();
    expect(screen.getAllByText("Periodo al día").length).toBeGreaterThan(0);
    expect(screen.getByText(/Corte al .+ \(CDMX\)/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Ver validaciones" }));
    expect(screen.getByText(/Si el mes terminara hoy/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
  });

  it("mes pasado con pendientes: razones humanas con su «Revisar …», sin CTA", async () => {
    const gaps = { ...contractOrder, id: "og", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    mocks.state.orders = [gaps];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/pedido entregado sin fecha verificable/)).toBeTruthy());
    expect(screen.getByRole("button", { name: /Revisar pedidos/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
  });

  it("no permite cerrar el periodo si falla la carga de cobros", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue(payments);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByText("$350.00").length).toBeGreaterThan(0));
    mocks.loadOrderPaymentsDocs.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await screen.findByText(/No se pudieron cargar los cobros/i);
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reintentar fuentes" }));
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(mocks.loadLatestClose).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar /i })).toBeTruthy());
  });

  it("no permite cerrar mientras los cobros siguen cargando", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    let resolvePayments!: (value: Record<string, OrderPayment[]>) => void;
    mocks.loadOrderPaymentsDocs.mockReset().mockImplementation(() => new Promise((resolve) => { resolvePayments = resolve; }));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalled());
    resolvePayments(payments);
  });

  it("no permite cerrar si no se pudo comprobar si el periodo ya tiene un cierre", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    mocks.loadLatestClose.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect((await screen.findAllByText(/No se pudieron verificar todas las fuentes financieras/i)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
  });

  it("oculta el cierre anterior mientras carga otra tienda y cuando falla su lectura", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    const currentPeriod = currentMonthIso(1).slice(0, 7);
    let rejectStoreB!: (error: Error) => void;
    mocks.loadLatestClose.mockReset().mockImplementation((storeId, period) => {
      if (storeId === "s2") {
        return new Promise((_resolve, reject) => { rejectStoreB = reject; });
      }
      if (period === currentPeriod) return Promise.resolve(null);
      return Promise.resolve({
        id: "s1__previous__v7", storeId: "s1", period, version: 7,
        authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
        coverageComplete: true,
        totals: { salesCents: 123456, costCents: 10000, expensesCents: 0, operatingResultCents: 113456, collectionsCents: 0 },
      });
    });

    const { rerender } = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(await screen.findByText("Ventas selladas")).toBeTruthy();
    expect(screen.getByText("$1,234.56")).toBeTruthy();

    mocks.activeStore = { ...mocks.activeStore, id: "s2" };
    rerender(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(rejectStoreB).toBeTypeOf("function"));
    expect(screen.queryByText("Ventas selladas")).toBeNull();
    expect(screen.queryByText("$1,234.56")).toBeNull();

    rejectStoreB(new Error("offline"));
    expect((await screen.findAllByText(/No se pudieron verificar todas las fuentes financieras/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Ventas selladas")).toBeNull();
    expect(screen.queryByText("$1,234.56")).toBeNull();
  });

  it("no muestra en otra tienda una lectura de cierre tardía de la tienda anterior", async () => {
    const currentPeriod = currentMonthIso(1).slice(0, 7);
    let resolveStoreAClose!: (value: unknown) => void;
    mocks.loadLatestClose.mockReset().mockImplementation((storeId, period) => {
      if (storeId === "s1" && period !== currentPeriod) {
        return new Promise((resolve) => { resolveStoreAClose = resolve; });
      }
      return Promise.resolve(null);
    });

    const { rerender } = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(resolveStoreAClose).toBeTypeOf("function"));

    mocks.activeStore = { ...mocks.activeStore, id: "s2" };
    rerender(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(mocks.loadLatestClose).toHaveBeenCalledWith("s2", expect.any(String), true));
    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenCalledWith("s2"));
    resolveStoreAClose({
      id: "s1__previous__v7", storeId: "s1", period: "previous", version: 7,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 123456, costCents: 10000, expensesCents: 0, operatingResultCents: 113456, collectionsCents: 0 },
    });

    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenCalledWith("s2"));
    expect(screen.queryByText("Ventas selladas")).toBeNull();
    expect(screen.queryByText("$1,234.56")).toBeNull();
    expect(screen.queryByText(/versión 7/)).toBeNull();
  });

  it("mes pasado íntegro y dueña: CTA → diálogo con resumen en centavos → confirmación idempotente y sello", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    // Dueña y mes anterior limpio: montar directo en el mes anterior.
    window.history.replaceState({}, "", "/");
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Periodo en curso/);
    // El mes actual está en curso: usar el botón Cerrar del mes anterior no
    // aplica aquí; validamos el flujo en el mes anterior navegando.
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Cerrar / }));
    expect(screen.getByText(/Confirmar cierre de/)).toBeTruthy();
    expect(screen.getByText(/fija una versión inmutable del periodo a tu nombre/)).toBeTruthy();
    // Tras autorizar, la recarga del periodo devuelve el snapshot sellado.
    const sealedSnapshot = {
      id: "s1__oct__v1", storeId: "s1", period: "2026-10", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 0, costCents: 0, expensesCents: 0, operatingResultCents: 0, collectionsCents: 0 },
    };
    mocks.loadLatestClose.mockResolvedValueOnce(null).mockResolvedValue(sealedSnapshot);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar cierre" }));
    await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
    const snapshot = mocks.authorizeMonthlyClose.mock.calls[0][0];
    expect(snapshot.version).toBe(1);
    expect(snapshot.totals.collectionsCents).toBe(0);
    expect(snapshot.coverageComplete).toBe(true);
    expect(snapshot.authorizedByUid).toBe("u_owner");
    expect(typeof snapshot.totals.operatingResultCents).toBe("number"); // totales del periodo (0 es válido sin ventas)
    // Sello de versión autorizada.
    await waitFor(() => expect(screen.getByText(/versión 1/)).toBeTruthy());
  });

  it("no es la dueña: puede consultar, sin CTA y con el texto que lo explica", async () => {
    mocks.draftOwnerId = "u_someone_else";
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Periodo en curso/);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Solo la dueña de la tienda puede confirmar/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
  });

  it("mes YA cerrado: sello con versión y enlace a reparto; sin CTA doble", async () => {
    mocks.draftOwnerId = "u_owner";
    const period = previousMonthKey();
    const closeId = `s1__${period}__v1`;
    mocks.loadLatestClose.mockReset().mockImplementation(async (_storeId, requestedPeriod) => requestedPeriod === period ? ({
      id: closeId, storeId: "s1", period, version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-11-02T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 25000, costCents: 0, expensesCents: 0, operatingResultCents: 25000, collectionsCents: 0 },
    }) : null);
    mocks.loadStoreProfitDistributions.mockResolvedValue([{
      id: `s1__${period}__distribution`, intentId: "distribution", storeId: "s1", period, closeId,
      authorizedAmountCents: 12345, split: { ferCents: 6173, oliviaCents: 3703, investorCents: 2469 },
      status: "authorized", authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      createdBy: "u_owner", createdAt: "2026-12-02T10:00:00.000Z",
    }]);
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getAllByText(/Cerrado/).length).toBeGreaterThanOrEqual(1)); // sello + subtítulo
    expect(screen.getByText(/versión 1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ir a reparto de utilidades/ })).toBeTruthy();
    expect(screen.getByText("$123.45")).toBeTruthy();
    expect(screen.queryByText("En revisión")).toBeNull();
    expect(screen.queryByText(/Información que requiere revisión/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Cerrar / })).toBeNull();
  });
});

describe("#594 — el cierre sella la revisión que se vio en la vista previa", () => {
  const PREV_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" })
    .format(new Date(new Date(currentMonthIso(1)).getTime() - 15 * 24 * 60 * 60 * 1000));

  function asOwnerOfLastMonth(pointOperations: PointOperation[] = []) {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    mocks.state.points = [{ id: "s1__mostrador", storeId: "s1", name: "Mostrador", active: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }];
    mocks.state.pointOperations = pointOperations;
    window.history.replaceState({}, "", "/");
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  }

  const lastMonthCut = (id: string, status: PointOperation["status"] = "pendiente_de_cobro"): PointOperation => ({
    id, storeId: "s1", pointId: "s1__mostrador", kind: "corte", confirmedBy: "u_owner", confirmedAt: "2026-10-10T12:00:00.000Z",
    status, effectiveDate: `${PREV_MONTH}-10`,
    totals: { grossSaleCents: 136000, commissionCents: 27200, netCents: 108800, soldCostCents: 90000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 18800, remainingUnits: 7 },
  });

  async function confirmLastMonthClose() {
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Cerrar / }));
    const dialog = screen.getByRole("dialog", { name: /Confirmar cierre de/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar cierre" }));
    return dialog;
  }

  it.each([[125, true], [0, false], [undefined, true]] as const)(
    "sella por liquidación sin confundir huella vigente y cotejo de efectivo %s", async (cashCents, pending) => {
      mocks.state.orders = [];
      mocks.loadSettlementCloseEvidence.mockResolvedValue({ startsIn: PREV_MONTH, orders: {}, retainedCosts: {}, expenses: {} });
      mocks.loadCloseReconciliation.mockResolvedValue({
        id: `s1__${PREV_MONTH}`, storeId: "s1", period: PREV_MONTH, revision: 1,
        observed: { cashCents, transferCents: 0 }, sourceFingerprint: 'sources:v2:{"collections":[],"excluded":[]}',
        updatedBy: "u_owner", updatedAt: "2026-12-01T00:00:00Z",
      });
      asOwnerOfLastMonth();
      await confirmLastMonthClose();
      await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
      expect(mocks.authorizeMonthlyClose.mock.calls[0][0]).toMatchObject({
        recognitionBasis: "settlement", reconciliationPending: pending,
        collectionReview: { media: [
          expect.objectContaining({ medium: "cash", registeredCents: 0, observedCents: cashCents ?? null, differenceCents: cashCents ?? null }),
          expect.objectContaining({ medium: "transfer", differenceCents: 0 }),
        ] },
        totals: { collectionsCents: 0, operatingResultCents: 0 },
      });
    }
  );

  it("blocks authorization when loading receipts fails", async () => {
    mocks.loadOrderPaymentsDocs.mockRejectedValue(new Error("offline"));
    asOwnerOfLastMonth();
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await screen.findByText("No se pudieron cargar los cobros.");
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
    expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
  });

  it("blocks pending and partial receipt loads, then retries with exact positive receipts", async () => {
    const dated = { ...payments.o1[0], date: `${PREV_MONTH}-10`, amount: 250.13 };
    let complete: (value: Record<string, OrderPayment[]>) => void = () => {};
    const pending = new Promise<Record<string, OrderPayment[]>>((resolve) => { complete = resolve; });
    mocks.loadOrderPaymentsDocs.mockReturnValue(pending);
    asOwnerOfLastMonth();
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
    complete({});
    await screen.findByText("No se pudieron cargar los cobros.");
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
    mocks.loadOrderPaymentsDocs.mockResolvedValue({ o1: [dated] });
    fireEvent.click(screen.getByRole("button", { name: "Reintentar fuentes" }));
    fireEvent.click(await screen.findByRole("button", { name: /Cerrar / }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar cierre" }));
    await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
    expect(mocks.authorizeMonthlyClose.mock.calls[0][0]).toMatchObject({
      totals: { collectionsCents: 25013 }, coverageComplete: true,
    });
  });

  it.each(["receipts", "expenses", "historical adjustments", "settlement evidence", "changed receipts"] as const)(
    "rechecks %s at confirmation and never sends an invalid snapshot",
    async (failure) => {
      asOwnerOfLastMonth();
      fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
      fireEvent.click(await screen.findByRole("button", { name: /Cerrar / }));
      if (failure === "receipts") mocks.loadOrderPaymentsDocs.mockRejectedValueOnce(new Error("offline"));
      if (failure === "expenses") mocks.loadCloseCore.mockRejectedValueOnce(new Error("offline"));
      if (failure === "historical adjustments") mocks.loadHistoricalFinancialAdjustments.mockRejectedValueOnce(new Error("offline"));
      if (failure === "settlement evidence") mocks.loadSettlementCloseEvidence.mockRejectedValueOnce(new Error("offline"));
      if (failure === "changed receipts") mocks.loadOrderPaymentsDocs.mockResolvedValueOnce({
        o1: [{ ...payments.o1[0], date: `${PREV_MONTH}-10`, amount: 210 }],
      });
      fireEvent.click(screen.getByRole("button", { name: "Confirmar cierre" }));
      await screen.findByText(/Las fuentes del cierre cambiaron/);
      expect(screen.queryByRole("dialog", { name: /Confirmar cierre de/ })).toBeNull();
      expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
    },
  );

  it("blocks while a mandatory cost source is unavailable", async () => {
    mocks.loadAdoptedCostBases.mockRejectedValue(new Error("costs offline"));
    asOwnerOfLastMonth();
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await screen.findByRole("button", { name: "Reintentar fuentes" });
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
    expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
  });

  it("discards an in-flight confirmation after changing to another month", async () => {
    asOwnerOfLastMonth();
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    fireEvent.click(await screen.findByRole("button", { name: /Cerrar / }));
    let finish: (value: typeof payments) => void = () => {};
    mocks.loadOrderPaymentsDocs.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar cierre" }));
    await screen.findByRole("button", { name: "Autorizando…" });
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs.mock.calls.length).toBeGreaterThanOrEqual(3));
    // Navigate outside the modal as a router/store switch can do during the await.
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior", hidden: true }));
    finish(payments);
    await screen.findByText(/Las fuentes del cierre cambiaron/);
    expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
  });

  it("la autorización lleva los cortes y cobros que la vista previa mostró", async () => {
    const reviewed: PointOperation[] = [
      lastMonthCut("corte_nov_a"),
      { id: "cobro_a", storeId: "s1", pointId: "s1__mostrador", kind: "cobro", confirmedBy: "u_owner", confirmedAt: "2026-10-12T12:00:00.000Z", corteId: "corte_nov_a", amountCents: 108800, method: "cash", date: `${PREV_MONTH}-12` },
    ];
    asOwnerOfLastMonth(reviewed);

    await confirmLastMonthClose();

    await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
    expect(mocks.authorizeMonthlyClose.mock.calls[0][1]).toEqual(reviewed);
  });

  it("opens the exact order shown with its canonical folio", async () => {
    const id = "order_abcdef-123456";
    mocks.state.orders = [{ ...contractOrder, id }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click((await screen.findByText("Ventas de productos entregados")).closest("button")!);
    const detail = within(await screen.findByRole("dialog"));
    expect(detail.getByText("#123456")).toBeInTheDocument();
    fireEvent.click(detail.getByRole("button", { name: "Ver pedido #123456" }));
    expect(window.location.pathname).toBe("/pedidos/order_abcdef-123456/ver");
  });

  it.each([
    ["Ventas de productos entregados", 2], ["Costo de venta", 2], ["Gastos operativos", 2],
    ["Margen bruto", 4], ["Resultado operativo", 6],
  ] as const)(
    "#911 distingue cortes iguales y abre su origen desde %s", async (label, count) => {
      asOwnerOfLastMonth([lastMonthCut("corte_a"), lastMonthCut("corte_b")]);
      fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
      await screen.findByRole("button", { name: /Cerrar / });
      fireEvent.click(screen.getByText(label).closest("button")!);
      const sheet = within(await screen.findByRole("dialog"));
      const actions = sheet.getAllByRole("button", { name: /Ver corte/i });
      expect(actions).toHaveLength(count);
      expect(actions.filter(action => action.getAttribute("aria-label")?.includes("06:00:00 · 2"))).toHaveLength(count / 2);
      expect(sheet.getAllByText(/Corte · 06:00:00 · 2/).length).toBeGreaterThan(0);
      expect(sheet.queryByText(/corte_[ab]/)).toBeNull();
      for (const action of actions) {
        fireEvent.click(action);
        expect(window.location.pathname).toBe("/ventas/puntos/s1__mostrador");
        expect(window.location.search).toBe(action.getAttribute("aria-label")?.includes("06:00:00 · 2") ? "?corte=corte_a" : "?corte=corte_b");
        // #880: opened from the close, the ficha's «Volver» (history.back) returns here.
        expect(window.history.state?.fromPointList).toBe(true);
      }
      cleanup();
      render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
      await screen.findByRole("button", { name: /Cerrar / });
      expect(mocks.loadLatestClose).toHaveBeenLastCalledWith("s1", PREV_MONTH, true);
    },
  );

  it("#911 conserva el pedido y el subtotal al buscar un corte en ventas mixtas", async () => {
    const cut = { ...lastMonthCut("corte_a"), effectiveDate: currentMonthIso(10).slice(0, 10) };
    asOwnerOfLastMonth([cut]);
    fireEvent.click((await screen.findByText("Ventas de productos entregados")).closest("button")!);
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("$1,860.00")).toBeTruthy();
    const search = sheet.getByLabelText(/Buscar por folio/);
    fireEvent.change(search, { target: { value: "06:00:00" } });
    expect(sheet.getByText("Subtotal filtrado").parentElement).toHaveTextContent("$1,360.00");
    expect(sheet.queryByRole("button", { name: /Ver pedido/ })).toBeNull();
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(sheet.getByRole("button", { name: /Ver pedido #O1/ }));
    expect(window.location.pathname).toBe("/pedidos/o1/ver");
  });

  it("#911 no ofrece los cortes vivos de un periodo sellado", async () => {
    mocks.loadLatestClose.mockImplementation(async (storeId, period) => period === PREV_MONTH ? {
      id: "sealed", storeId, period, version: 1, coverageComplete: true,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T00:00:00.000Z",
      totals: { salesCents: 136000, costCents: 90000, expensesCents: 27200, operatingResultCents: 18800, collectionsCents: 0 },
    } : null);
    asOwnerOfLastMonth([lastMonthCut("corte_a")]);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText("Ventas selladas");
    expect(screen.getByText("Ventas selladas").closest("button")).toBeNull();
    expect(screen.queryByRole("button", { name: /Ver corte/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Cobros y conciliación" })).toBeNull();
  });

  it("el detalle de ventas usa una referencia legible y oculta IDs internos de cortes", async () => {
    asOwnerOfLastMonth([lastMonthCut("corte_id_interno_123")]);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByText("Ventas de productos entregados").closest("button")!);
    const detail = await screen.findByRole("dialog");
    expect(within(detail).getByText(/Corte del/)).toBeInTheDocument();
    expect(within(detail).queryByText(/corte_id_interno_123/)).toBeNull();
    expect(within(detail).getByLabelText(/Buscar por folio/)).toBeInTheDocument();
  });

  it("si cambió un corte o cobro del periodo, cierra la confirmación y lo anuncia para revisar los importes", async () => {
    asOwnerOfLastMonth([lastMonthCut("corte_nov_a")]);
    mocks.authorizeMonthlyClose.mockRejectedValueOnce(Object.assign(
      new Error("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre."),
      { name: "PointCloseConflict" }
    ));

    await confirmLastMonthClose();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre.");
    // The confirmation closes so the preview and its amounts are back in view, ready to be reviewed again.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Confirmar cierre de/ })).toBeNull());
    expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy();
  });

  it("un rechazo que no es de revisión se lee dentro de la confirmación, que sigue abierta", async () => {
    asOwnerOfLastMonth();
    mocks.authorizeMonthlyClose.mockRejectedValueOnce(new Error("offline"));

    const dialog = await confirmLastMonthClose();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("No se pudo autorizar el cierre. Revisa tu conexión; si persiste, verifica que eres la dueña de la tienda.");
    expect(screen.getByRole("button", { name: "Confirmar cierre" })).toBeEnabled();
  });
});


describe("#629 — preparación del mes y referencia estimada", () => {
  it("la dueña confirma desde la cola una fecha respaldada sin editar el recibo", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    mocks.activeStore.memberUids = ["u_owner", "u_member"];
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [{ ...payments.o1[0], id: "pay_undated", date: undefined, amount: 350 }],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Revisar cobros" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar fecha con evidencia" }));
    expect(screen.getByLabelText("Fecha del cobro según evidencia")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Fecha del cobro según evidencia"), { target: { value: "2026-12-04" } });
    fireEvent.change(screen.getByLabelText("Referencia de evidencia"), { target: { value: "Comprobante ref. 84" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar fecha confirmada" }));

    await waitFor(() => expect(mocks.confirmUndatedPaymentDate).toHaveBeenCalledWith({
      storeId: "s1", orderId: "o1", paymentId: "pay_undated", date: "2026-12-04",
      evidenceRef: "Comprobante ref. 84", expectedRevision: 0,
    }));
  });

  it("el formulario bloquea una fecha futura antes de confirmar", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    mocks.activeStore.memberUids = ["u_owner", "u_member"];
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [{ ...payments.o1[0], id: "pay_undated", date: undefined, amount: 350 }],
    });
    const [year, month, day] = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date()).split("-").map(Number);
    const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Revisar cobros" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar fecha con evidencia" }));
    fireEvent.change(screen.getByLabelText("Fecha del cobro según evidencia"), { target: { value: tomorrow } });
    fireEvent.change(screen.getByLabelText("Referencia de evidencia"), { target: { value: "Folio 84" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar fecha confirmada" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("La fecha del cobro no puede ser posterior a hoy en CDMX.");
    expect(mocks.confirmUndatedPaymentDate).not.toHaveBeenCalled();
  });

  it("un miembro ve la ruta para la dueña sin poder confirmar la fecha del cobro", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    mocks.activeStore.memberUids = ["u_owner", "u_member"];
    mocks.draftOwnerId = "u_member";
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [{ ...payments.o1[0], id: "pay_undated", date: undefined, amount: 350 }],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Revisar cobros" }));
    expect(await screen.findByText(/Solo la dueña puede confirmar la fecha con evidencia/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirmar fecha con evidencia" })).toBeNull();
    expect(mocks.confirmUndatedPaymentDate).not.toHaveBeenCalled();
  });

  it("la dueña puede corregir una fecha confirmada mediante una nueva revisión", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    mocks.activeStore.memberUids = ["u_owner", "u_member"];
    mocks.draftOwnerId = "u_owner";
    mocks.state.orders = [{ ...contractOrder, paymentsReceivedCents: 35000 }];
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [{ ...payments.o1[0], id: "pay_undated", date: undefined, amount: 350 }],
    });
    mocks.loadUndatedPaymentDateConfirmations.mockResolvedValue([{
      id: "s1__o1__pay_undated__r1", storeId: "s1", kind: "payment_date_confirmation", orderId: "o1",
      paymentId: "pay_undated", amountCents: 35000, method: "cash", date, evidenceRef: "Folio anterior",
      revision: 1, supersedes: null, createdAt: "2026-12-01T12:00:00.000Z", createdBy: "u_owner",
    }]);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "Corregir fecha confirmada" }));
    expect(screen.getByLabelText("Fecha del cobro según evidencia")).toHaveValue(date);
    fireEvent.change(screen.getByLabelText("Fecha del cobro según evidencia"), { target: { value: date } });
    fireEvent.change(screen.getByLabelText("Referencia de evidencia"), { target: { value: "Folio corregido" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar fecha confirmada" }));
    await waitFor(() => expect(mocks.confirmUndatedPaymentDate).toHaveBeenCalledWith({
      storeId: "s1", orderId: "o1", paymentId: "pay_undated", date,
      evidenceRef: "Folio corregido", expectedRevision: 1,
    }));
  });

  it("el heredado con promesa del mes muestra su impacto estimado APARTE del resultado verificado", async () => {
    mocks.state.orders = [
      {
        ...contractOrder,
        id: "o_heredado",
        orderStatus: "delivered",
        promisedDate: currentMonthIso(5).slice(0, 10),
        items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 2, unitPrice: 150, subtotal: 300, cost: 80 }],
        deliveries: [],
        paymentsReceivedCents: 0,
      },
    ];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/IMPACTO ESTIMADO DE PEDIDOS HEREDADOS/i)).toBeTruthy());
    expect(screen.getByText("$300.00")).toBeTruthy();
    expect(screen.getByText(/Referencia: fecha prometida/i)).toBeTruthy();
    openHelp("Ayuda: pedidos heredados");
    expect(screen.getByText(/venta estimada, fuera del resultado verificado/i)).toBeTruthy();
    expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy();
  });

  it("el mes revisado se conserva al volver de un origen (ida y vuelta con sessionStorage)", async () => {
    const { unmount } = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    unmount();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // El mes conservado NO es el en curso: «Mes siguiente» vuelve a habilitarse.
    await waitFor(() => expect(screen.getByRole("button", { name: "Mes siguiente" })).toBeEnabled());
  });
});

describe("#630 — base heredada de transición en pantalla", () => {
  it("la línea sin captura de un producto previo al hito adopta el costo de catálogo y NO enciende «En revisión»", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p_legado", productName: "Aro plata", quantity: 1, unitPrice: 150, subtotal: 150 }],
      deliveries: [{
        id: "d1", orderId: "o1", storeId: "s1",
        deliveredAt: currentMonthIso(10), recordedAt: currentMonthIso(10), by: "u1",
        lines: [{ productId: "p_legado", quantity: 1 }],
      }],
    }];
    mocks.state.products = [{
      id: "p_legado", storeId: "s1", name: "Aro plata", category: "jewelry", isPublic: true,
      createdAt: "2026-10-05T10:00:00.000Z", updatedAt: "2026-10-05T10:00:00.000Z", cost: 80,
    } as Product];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // El costo adoptado se lee en el hero del resultado ($150 − $80 = $70).
    await waitFor(() => expect(screen.getAllByText("$70.00").length).toBeGreaterThanOrEqual(1));
    // La nota informativa explica la base heredada.
    expect(screen.getByText(/base heredada de transición/i)).toBeTruthy();
    // No es un pendiente: la cobertura queda sin «En revisión».
    expect(screen.queryByText("En revisión")).toBeNull();
  });
});

describe("#631 — conciliación de cobros por medio", () => {
  beforeEach(() => {
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
  });
  afterEach(() => {
    delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
    delete (mocks.activeStore as { memberUids?: string[] }).memberUids;
    mocks.draftOwnerId = undefined;
  });

  it("la dueña captura lo observado, ve la diferencia pendiente y guarda la conciliación", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());
    // Los dos medios del cotejo están presentes con su registrado del contrato ($350 efectivo).
    expect(screen.getByText("Efectivo")).toBeTruthy();
    expect(screen.getByText("Transferencia")).toBeTruthy();
    expect(screen.getAllByText("$350.00").length).toBeGreaterThanOrEqual(1);
    // Captura lo observado en efectivo: $300 → diferencia −$50 pendiente.
    const efectivo = screen.getByLabelText("Observado (efectivo)");
    fireEvent.change(efectivo, { target: { value: "300" } });
    expect(await screen.findByText(/diferencia −\$50\.00/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { observed?: { cashCents?: number }; revision: number };
    expect(saved.observed).toEqual({ cashCents: 30000 });
    expect(saved.revision).toBe(0);
  });

  // Devolución Testing 12-dic (Mayor, F3): las reglas permiten preparar la
  // conciliación a una integrante (isMember) y la UI le habilita captura y
  // «Guardar conciliación»; el guardado NO puede retornar en silencio por
  // exigir isOwner — el trabajo de la integrante se pierde con creencia de
  // éxito. La guarda debe seguir a canPrepareReconciliation.
  it("una integrante guarda la conciliación que capturó (sin devolución silenciosa)", async () => {
    mocks.activeStore.ownerUid = "u_owner";
    mocks.activeStore.memberUids = ["u_owner", "u_member"];
    mocks.draftOwnerId = "u_member";
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());

    const efectivo = screen.getByLabelText("Observado (efectivo)");
    fireEvent.change(efectivo, { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));

    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { observed?: { cashCents?: number }; updatedBy?: string };
    expect(saved.observed).toEqual({ cashCents: 30000 });
    expect(saved.updatedBy).toBe("u_member");
  });

  it("explica al operador sin permiso de conciliación cómo solicitar acceso sin confundirlo con autorizar el cierre", async () => {
    (mocks.activeStore as { ownerUid?: string; memberUids?: string[] }).ownerUid = "u_owner";
    (mocks.activeStore as { memberUids?: string[] }).memberUids = ["u_owner"];
    mocks.draftOwnerId = "u_operator";

    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());

    expect(screen.queryByLabelText("Observado (efectivo)")).toBeNull();
    expect(screen.queryByRole("button", { name: "Guardar conciliación" })).toBeNull();
    expect(screen.getByText(/La conciliación la puede preparar la dueña o una persona integrante/i)).toBeTruthy();
    expect(screen.getByText(/Pide a la dueña que invite tu cuenta desde Configuración de tienda, sección Miembros/i)).toBeTruthy();
    expect(screen.getByText(/El cierre oficial y el reparto siguen reservados a la dueña/i)).toBeTruthy();
  });

  it("un cargo personal y una transferencia de reparto se anotan y viajan en el guardado", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Cargo personal de la tarjeta")).toBeTruthy());
    fireEvent.change(screen.getAllByLabelText("Importe")[0], { target: { value: "450" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Compra personal" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Agregar" })[0]);
    expect(await screen.findByText(/fuera de gastos de tienda — Compra personal/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Importe")[1], { target: { value: "1500" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Agregar" })[1]);
    expect(await screen.findByText(/de un reparto previo/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as {
      personalCardCharges?: Array<{ amountCents: number; motive: string }>;
      priorDistributionTransfers?: Array<{ amountCents: number }>;
    };
    expect(saved.personalCardCharges).toEqual([expect.objectContaining({ amountCents: 45000, motive: "Compra personal" })]);
    expect(saved.priorDistributionTransfers).toEqual([expect.objectContaining({ amountCents: 150000 })]);

  });

  it("guarda por separado el total del estado compartido y la parte identificada como negocio", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Total del estado compartido (opcional)"), { target: { value: "2000" } });
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "800" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as {
      cardStatement?: { sharedCents?: number; businessCents?: number };
    };
    expect(saved.cardStatement).toEqual(expect.objectContaining({ sharedCents: 200000, businessCents: 80000, confirmedBy: "u_owner" }));
    expect(typeof (saved.cardStatement as Record<string, unknown>).confirmedAt).toBe("string");
  });

  it("rechaza importes negativos del estado compartido antes de guardar", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Total del estado compartido (opcional)"), { target: { value: "-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/no pueden ser negativos/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("rechaza fracciones menores al centavo en el estado de cuenta", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "1.005" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/máximo dos decimales/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("guarda la fecha límite del ciclo con historial de valor anterior, actor y momento", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    const dueDate = await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.change(dueDate, { target: { value: "2026-12-15" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: { dueDate?: string; dueDateHistory?: Array<Record<string, unknown>> } };
    expect(saved.cardStatement?.dueDate).toBe("2026-12-15");
    expect(saved.cardStatement?.dueDateHistory?.[0]).toEqual(expect.objectContaining({
      event: "due_date_changed", previousDueDate: null, nextDueDate: "2026-12-15", changedBy: "u_owner",
    }));
    expect(typeof saved.cardStatement?.dueDateHistory?.[0].changedAt).toBe("string");
  });

  it("muestra la fecha confirmada y no la retira al guardar un campo vacío sin acción explícita", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 1,
      cardStatement: { businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    const dueDate = await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.change(dueDate, { target: { value: "" } });
    expect(await screen.findByText(/Fecha límite confirmada:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/acción explícita de retiro/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("retira importes solo con motivo y confirmación, dejando historial sin saldo cero", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 4,
      cardStatement: { sharedCents: 80000, businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    expect(await screen.findByText(/Confirmado actualmente: compartido \$800\.00 · negocio \$700\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retirar confirmación de importes" }));
    const confirm = screen.getByRole("button", { name: "Confirmar retiro" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Motivo del retiro"), { target: { value: "El estado pertenecía a otra cuenta" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: Record<string, unknown> };
    expect(saved.cardStatement).not.toHaveProperty("sharedCents");
    expect(saved.cardStatement).not.toHaveProperty("businessCents");
    expect(saved.cardStatement).toEqual(expect.objectContaining({ dueDate: "2026-12-15" }));
    expect(saved.cardStatement?.confirmationRetirements).toEqual([expect.objectContaining({
      event: "statement_confirmation_retired", previousSharedCents: 80000, previousBusinessCents: 70000,
      previousConfirmedBy: "u_owner", previousConfirmedAt: "",
      reason: "El estado pertenecía a otra cuenta", retiredBy: "u_owner",
    })]);
    expect(typeof (saved.cardStatement?.confirmationRetirements as Array<Record<string, unknown>>)[0].retiredAt).toBe("string");
  });

  it("vaciar los importes y guardar conserva la confirmación activa y la muestra aparte", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 1,
      cardStatement: { sharedCents: 80000, businessCents: 70000 }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    fireEvent.change(await screen.findByLabelText("Total del estado compartido (opcional)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "" } });
    expect(await screen.findByText(/Confirmado actualmente: compartido \$800\.00 · negocio \$700\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/confirmados siguen vigentes/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("quitar vencimiento requiere motivo y registra el cambio sin alterar el importe de negocio", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 2,
      cardStatement: { businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.click(await screen.findByRole("button", { name: "Quitar fecha confirmada" }));
    const confirm = screen.getByRole("button", { name: "Confirmar retiro" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Motivo del retiro"), { target: { value: "La fecha del estado cambió" } });
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: { businessCents?: number; dueDate?: string; dueDateHistory?: Array<Record<string, unknown>> } };
    expect(saved.cardStatement?.businessCents).toBe(70000);
    expect(saved.cardStatement?.dueDate).toBeUndefined();
    expect(saved.cardStatement?.dueDateHistory?.[0]).toEqual(expect.objectContaining({
      event: "due_date_removed", previousDueDate: "2026-12-15", nextDueDate: null,
      reason: "La fecha del estado cambió", changedBy: "u_owner",
    }));
  });
});

describe("#458 r2 — sellados y divergencia", () => {
  it("muestra el ajuste pendiente con su impacto y lleva al cierre de origen", async () => {
    const prevMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" })
      .format(new Date(new Date(currentMonthIso(1)).getTime() - 15 * 24 * 60 * 60 * 1000));
    mocks.loadCloseAdjustmentsForStore.mockResolvedValue([{
      id: "adjustment-pending", storeId: "s1", originCloseId: `s1__${prevMonth}__v1`, appliesTo: currentMonthIso(1).slice(0, 7),
      differenceCents: -20000, kind: "pending", confirmed: false, createdBy: "u_owner", createdAt: "2026-12-01T00:00:00.000Z",
    }]);
    mocks.loadLatestClose.mockImplementation(async (_storeId, period) => period === prevMonth ? ({
      id: `s1__${prevMonth}__v1`, storeId: "s1", period, version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T00:00:00.000Z", totals: { operatingResultCents: 30000 },
    }) : null);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    expect(await screen.findByText(/Ajuste pendiente de aplicar/)).toBeTruthy();
    expect(screen.getByText("−$200.00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ver cierre de/ }));
    expect(await screen.findByText(/pendiente\(s\) de aplicar desde este periodo/)).toBeTruthy();
  });

  it("avisa si cambian los cobros aunque el resultado operativo siga igual", async () => {
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      totals: { salesCents: 50000, costCents: 20000, expensesCents: 0, operatingResultCents: 30000, collectionsCents: 0 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Los datos actuales del periodo difieren/)).toBeTruthy());
  });

  it("no declara íntegro ni habilita cerrar mientras los cobros del periodo siguen cargando", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    let resolvePayments!: (value: Record<string, OrderPayment[]>) => void;
    mocks.loadOrderPaymentsDocs.mockReset().mockReturnValue(new Promise((resolve) => { resolvePayments = resolve; }));
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();

    resolvePayments(payments);
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy());
    expect(screen.getByText(/El cálculo cumple las condiciones de cierre/)).toBeTruthy();
  });

  it("estado cerrado muestra los IMPORTES SELLADOS y avisa si el recálculo difiere", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 100000, costCents: 40000, expensesCents: 10000, operatingResultCents: 50000, collectionsCents: 0 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Resultado sellado/)).toBeTruthy());
    expect(screen.getAllByText("$500.00").length).toBeGreaterThanOrEqual(1); // sellado (héroe y fila)
    expect(screen.getByText(/Los datos actuales del periodo difieren de esta versión sellada/)).toBeTruthy();

  });

  it("#633 B1 — con cobros ilegibles NO fabrica divergencia: verificación no disponible + reintento", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 100000, costCents: 40000, expensesCents: 10000, operatingResultCents: 50000, collectionsCents: 0 },
    });
    mocks.loadOrderPaymentsDocs.mockReset().mockRejectedValue(new Error("read failed"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Verificación no disponible: no se pudieron leer todas las fuentes/)).toBeTruthy());
    expect(screen.queryByText(/Los datos actuales del periodo difieren de esta versión sellada/)).toBeNull();
    // La tarjeta de fallo y el reintento son visibles TAMBIÉN con cierre sellado (B1).
    expect(screen.getByRole("button", { name: "Reintentar fuentes" })).toBeTruthy();
  });

  it("#633 B5 — verificación de repartos fallida nunca lee «Periodo al día»", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadStoreProfitDistributions.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Verificación de repartos no disponible/)).toBeTruthy());
    expect(screen.queryByText("Periodo al día")).toBeNull();
  });

  it("#620 (QA): la regla de la versión sellada se lee UNA sola vez y los botones de mes miden ≥40 px", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      coverageComplete: true,
      totals: { salesCents: 100000, costCents: 40000, expensesCents: 10000, operatingResultCents: 50000, collectionsCents: 0 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const prev = await screen.findByRole("button", { name: "Mes anterior" });
    // El control se sirve con objetivo táctil cómodo (ancho mínimo 40 px).
    expect(prev.className).toContain("min-w-10");
    fireEvent.click(prev);
    await waitFor(() => expect(screen.getByText(/Autorizado por/)).toBeTruthy());
    // La regla «nueva versión (#202), nunca editan ésta» aparece UNA vez (la
    // advertencia de divergencia ya no la repite).
    expect(screen.getAllByText(/nunca editan ésta/)).toHaveLength(1);
  });
});

describe("#631 r2 — invalidación al cambiar orígenes y cruce de identidad", () => {
  beforeEach(() => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
  });
  afterEach(() => {
    delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
    mocks.draftOwnerId = undefined;
  });

  it("una conciliación guardada cuya huella de cobros ya no coincide se declara INVALIDADA y avisa sin bloquear (#968)", async () => {
    // Revisión guardada sobre otros cobros (huella vieja) — el periodo es
    // limpio, pero la verificación quedó obsoleta: no puede presentarse
    // como íntegra ni habilitar «Cerrar».
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__2026-10", storeId: "s1", period: "2026-10", revision: 2,
      observed: { cashCents: 30000, transferCents: 0 },
      sourceFingerprint: "fp_de_otros_cobros",
      updatedBy: "u_owner", updatedAt: "2026-11-30T10:00:00.000Z",
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(await screen.findByText(/Invalidada/)).toBeTruthy();
    expect(screen.getAllByText(/cobros cambiaron despu[eé]s de cotejarse/i).length).toBeGreaterThanOrEqual(1); // aviso consultable
    // El aviso no bloquea: el cierre sigue disponible con la salvedad visible.
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.getByRole("button", { name: /Cerrar /i })).toBeTruthy();
  });

  it("#631 QA: al sustituir el cobro por otro con el mismo total se invalida antes de cerrar", async () => {
    const now = currentMonthIso(10).slice(0, 7).split("-").map(Number);
    const previous = new Date(Date.UTC(now[0], now[1] - 2, 8));
    const effectiveDate = previous.toISOString().slice(0, 10);
    const period = effectiveDate.slice(0, 7);
    const oldSource: PointOperation = {
      id: "ad000000000000000000", storeId: "s1", pointId: "s1__p", kind: "cobro",
      confirmedBy: "u_owner", confirmedAt: `${effectiveDate}T12:00:00.000Z`, date: effectiveDate,
      method: "transfer", amountCents: 50000,
    };
    const newSource: PointOperation = { ...oldSource, id: "bE000000000000000000" };
    const oldClose = monthlyClose({
      storeId: "s1", month: { year: previous.getUTCFullYear(), month: previous.getUTCMonth() + 1 },
      orders: [], paymentsByOrder: {}, expenses: [], pointOperations: [oldSource], points: [],
    });
    mocks.state.pointOperations = [newSource];
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: `s1__${period}`, storeId: "s1", period, revision: 1,
      observed: { transferCents: 50000 }, sourceFingerprint: collectionsSourcesFingerprint(oldClose),
      updatedBy: "u_owner", updatedAt: "2026-12-01T12:00:00.000Z",
    });

    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(await screen.findByText(/Invalidada/)).toBeTruthy();
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.getByRole("button", { name: /Cerrar /i })).toBeTruthy();
  });

  it("el guardado sella la huella de los cobros cotejados y una recarga con esa huella sigue «Guardada»", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue(null);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    fireEvent.change(await screen.findByLabelText("Observado (efectivo)"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { sourceFingerprint?: string; revision: number };
    expect(typeof saved.sourceFingerprint).toBe("string");
    expect(saved.sourceFingerprint!.length).toBeGreaterThan(0);
    // Recarga con EXACTAMENTE el doc guardado: la revisión sigue vigente.
    mocks.loadCloseReconciliation.mockResolvedValue({ ...saved, revision: 1 }); // el guardado real sella revisión 1
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Guardada · revisión 1/)).toBeTruthy());
    expect(screen.queryByText(/Invalidada/)).toBeNull();
  });

  it("cambiar de mes durante la carga no permite guardar el contexto anterior bajo la identidad nueva", async () => {
    mocks.loadCloseReconciliation.mockResolvedValueOnce({
      id: "s1__cur", storeId: "s1", period: "cur", revision: 1,
      observed: { cashCents: 99900 },
      sourceFingerprint: "fp_x",
      updatedBy: "u_owner", updatedAt: "2026-11-30T10:00:00.000Z",
    });
    let resolvePrevious: ((value: unknown) => void) | undefined;
    mocks.loadCloseReconciliation.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePrevious = resolve; })
    );
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    // El mes en curso cargó su conciliación ($999 observado en efectivo).
    await waitFor(() => expect(screen.getByLabelText("Observado (efectivo)")).toHaveValue("999"));
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    // Mientras carga la identidad nueva: sin borradores viejos y sin guardado.
    await waitFor(() => expect(screen.getByLabelText("Observado (efectivo)")).toHaveValue(""));
    const save = screen.getByRole("button", { name: "Guardar conciliación" });
    expect(save).toHaveAttribute("disabled");
    resolvePrevious?.(null);
    await waitFor(() => expect(screen.getByRole("button", { name: "Guardar conciliación" })).not.toHaveAttribute("disabled"));
  });
});

describe("#629 r2 — la cola conserva su contexto y explica el camino de evidencia", () => {
  it("cerrar y reabrir «Revisar» conserva la búsqueda y la posición de la cola (repro QA: #T00001 se perdía)", async () => {
    const gaps = { ...contractOrder, id: "order_d1", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    const otro = { ...contractOrder, id: "order_d2", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    mocks.state.orders = [gaps, otro];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    fireEvent.click(screen.getByRole("button", { name: "Revisar pedidos" }));
    const buscar = screen.getByLabelText(/Buscar por folio, clienta o producto/);
    fireEvent.change(buscar, { target: { value: "d1" } });
    // Debe seguir filtrada (menos filas que sin filtro).
    expect(screen.getAllByRole("button", { name: /Ver este pedido/ }).length).toBe(1);
    // Cierra (vuelve del detalle) y reabre: la búsqueda sigue ahí.
    fireEvent.click(screen.getByRole("button", { name: "Cerrar" }));
    fireEvent.click(screen.getByRole("button", { name: "Revisar pedidos" }));
    expect(screen.getByLabelText(/Buscar por folio, clienta o producto/)).toHaveValue("d1");
    expect(screen.getAllByRole("button", { name: /Ver este pedido/ }).length).toBe(1);
  });

  it("la cola de pedidos abre la consulta y explica qué evidencia de entrega confirmar", async () => {
    const gaps = { ...contractOrder, id: "order_d1", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    mocks.state.orders = [gaps];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    fireEvent.click(screen.getByRole("button", { name: "Revisar pedidos" }));
    expect(screen.getByText(/Confirma qué piezas se entregaron/)).toBeTruthy();
    expect(screen.getByText(/fecha real \(hoy o anterior\)/i)).toBeTruthy();
  });

  it("una sola excepción ocupa una hoja compacta, sin búsqueda, filtro ni nota redundante", async () => {
    const gap = { ...contractOrder, id: "order_d1", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    mocks.state.orders = [gap];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Preparación del periodo");
    fireEvent.click(screen.getByRole("button", { name: "Revisar pedidos" }));
    expect(screen.queryByLabelText(/Buscar por folio, clienta o producto/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Solo por determinar" })).toBeNull();
    expect(screen.queryByText(/Las correcciones se registran en la entidad de origen/)).toBeNull();
    expect(screen.getByRole("button", { name: "Ver este pedido" })).toBeTruthy();
  });
});

describe("#630 r2 — la base adoptada se sella y congela", () => {
  const legacyOrder: Order = {
    id: "o_legacy",
    storeId: "s1",
    customerId: "c1",
    items: [{ lineId: "l1", productId: "p_legado", productName: "Aro plata", quantity: 1, unitPrice: 150, subtotal: 150 }],
    deposit: 0,
    orderStatus: "delivered",
    paymentStatus: "paid",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deliveries: [{
      id: "dl1", orderId: "o_legacy", storeId: "s1",
      deliveredAt: currentMonthIso(10), recordedAt: currentMonthIso(10), by: "u1",
      lines: [{ productId: "p_legado", quantity: 1 }],
    }],
  };
  const legacyProduct = {
    id: "p_legado", storeId: "s1", createdAt: "2026-10-05T10:00:00.000Z", cost: 80,
    name: "Aro plata", category: "jewelry", slug: "aro-plata", status: "published", isPublic: true,
  };

  beforeEach(() => {
    (mocks.state as { products?: unknown }).products = [legacyProduct];
    mocks.state.orders = [legacyOrder];
    mocks.loadOrderPaymentsDocs.mockReset().mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, []])));
  });
  afterEach(() => {
    delete (mocks.state as { products?: unknown }).products;
  });

  it("al reconocer la línea heredada sella la base adoptada UNA vez con su procedencia", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/base heredada de transición/)).toBeTruthy());
    await waitFor(() => expect(mocks.adoptCostBase).toHaveBeenCalled());
    const sealed = mocks.adoptCostBase.mock.calls[0][0] as { id: string; unitCost: number; provenance: string; storeId: string };
    expect(sealed).toMatchObject({ id: "s1__p_legado__-", unitCost: 80, provenance: "catalog_at_adoption", storeId: "s1" });
    // Idempotente: el mismo cómputo no sella dos veces la misma dimensión.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mocks.adoptCostBase.mock.calls.filter((call) => (call[0] as { id: string }).id === "s1__p_legado__-")).toHaveLength(1);
  });

  it("con la base ya sellada, editar el catálogo NO cambia el costo del cierre", async () => {
    // Catálogo editado a $100 DESPUÉS de que la venta adoptó $80.
    (mocks.state as { products?: unknown }).products = [{ ...legacyProduct, cost: 100 }];
    mocks.loadAdoptedCostBases.mockResolvedValue([
      { id: "s1__p_legado__-", storeId: "s1", productId: "p_legado", variantId: null, unitCost: 80, provenance: "catalog_at_adoption", adoptedAt: "2026-12-01T10:00:00.000Z", adoptedBy: "u_owner" },
    ] as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // El costo heredado sigue en $80: la utilidad histórica no se reescribe.
    await waitFor(() => expect(screen.getByText(/−\$80\.00/)).toBeTruthy());
    expect(screen.queryByText(/−\$100\.00/)).toBeNull();
    // Nada nuevo que sellar.
    expect(mocks.adoptCostBase).not.toHaveBeenCalled();
  });
});

describe("#654 — importación opcional de estado de cuenta", () => {
  beforeEach(() => {
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
  });

  function currentPeriodKey(): string {
    const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
    const [year, month] = now.split("-").map(Number);
    return `${year}-${String(month).padStart(2, "0")}`;
  }

  function currentPeriodCsvDay(day: number): string {
    return `${currentPeriodKey()}-${String(day).padStart(2, "0")}`;
  }

  it("la dueña ve el botón de importar en la conciliación; una no-integrante no", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // #866 moved the reconciliation detail behind its review toggle: open it first.
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText(/Compara con tu arqueo o estado de cuenta/)).toBeTruthy());
    expect(screen.getByRole("button", { name: /Importar estado de cuenta/ })).toBeTruthy();
    cleanup();
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "otra_persona";
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // Non-members see the detail directly (no review toggle).
    await waitFor(() => expect(screen.getByText(/Compara con tu arqueo o estado de cuenta/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Importar estado de cuenta/ })).toBeNull();
  });

  it("un CSV legible muestra la vista previa exacta y confirmar sella la evidencia una sola vez", async () => {
    const csv = new File(
      [
        [
          "fecha,descripcion,referencia,monto",
          `${currentPeriodCsvDay(2)},Venta terminal,REF-1,1500.00`,
          `${currentPeriodCsvDay(5)},Comisión banco,REF-2,-58.30`,
        ].join("\n"),
      ],
      "dic.csv",
      { type: "text/csv" },
    );
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText(/Compara con tu arqueo o estado de cuenta/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Importar estado de cuenta/ }));
    const fileInput = document.querySelector<HTMLInputElement>("input[type=file]");
    expect(fileInput).toBeTruthy();
    fireEvent.change(fileInput!, { target: { files: [csv] } });
    await waitFor(() => expect(screen.getByText(/Vista previa/)).toBeTruthy());
    // #654 inc.4: la vista previa y la revisión de propuestas coexisten —
    // el mismo importe exacto puede aparecer en ambas secciones.
    expect(screen.getAllByText("$58.30").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("$1,500.00").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("$1,441.70")).toBeTruthy();
    expect(screen.getByText(/2 movimientos leídos/)).toBeTruthy();
    // #654 inc.4: la sección de propuestas de coincidencia es visible y de
    // sólo revisión — sin coincidencias, todo queda «sin coincidencia».
    expect(screen.getByText(/Coincidencias con tus registros/)).toBeTruthy();
    expect(screen.getByText(/no se aplican ni clasifican solas/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Confirmar importación/ }));
    await waitFor(() => expect(mocks.saveStatementImport).toHaveBeenCalledTimes(1));
    const saved = mocks.saveStatementImport.mock.calls[0][0] as { status: string; confirmedBy: string; totals: { netCents: number } };
    expect(saved.status).toBe("confirmada");
    expect(saved.confirmedBy).toBe("u_owner");
    expect(saved.totals.netCents).toBe(144170);
    // El diálogo se cierra tras confirmar: sin doble sellado en pantalla.
    await waitFor(() => expect(screen.queryByText(/Vista previa/)).toBeNull());
  });

  it("un archivo ilegible queda sin confirmar con sus errores visibles y sin botón de confirmar", async () => {
    const csv = new File(
      [
        [
          "fecha,descripcion,referencia,monto",
          `${currentPeriodCsvDay(2)},Venta terminal,REF-1,1500.00`,
          "2020-01-30,Fuera de periodo,REF-2,-58.30",
        ].join("\n"),
      ],
      "roto.csv",
      { type: "text/csv" },
    );
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText(/Compara con tu arqueo o estado de cuenta/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Importar estado de cuenta/ }));
    const fileInput = document.querySelector<HTMLInputElement>("input[type=file]");
    fireEvent.change(fileInput!, { target: { files: [csv] } });
    await waitFor(() => expect(screen.getByText(/no se pudo leer completo/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Confirmar importación/ })).toBeNull();
    expect(mocks.saveStatementImport).not.toHaveBeenCalled();
  });
});

describe("#866 — caché segura entre periodos", () => {
  it("volver a un periodo ya cargado muestra su resultado sin repetir las consultas", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    expect(mocks.loadCloseCore).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText(/Vista preliminar|Mes concluido|Cierre registrado|Cerrado/);
    expect(mocks.loadCloseCore).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Mes siguiente" }));
    // The revisit renders the SAME figures from the period cache — no third query round.
    await screen.findByText("$500.00");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mocks.loadCloseCore).toHaveBeenCalledTimes(2);
    expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalledTimes(2);
  });

  it("un cambio en las fuentes invalida la clave y revalida el periodo", async () => {
    const view = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("$500.00");
    expect(mocks.loadCloseCore).toHaveBeenCalledTimes(1);
    // A write to this store's data changes the request identity → refetch.
    mocks.state.orders = [...mocks.state.orders, { ...contractOrder, id: "o2", items: [{ lineId: "l2", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 100, subtotal: 100, cost: 40 }], deliveries: [{ ...contractOrder.deliveries![0], id: "d2", orderId: "o2" }] }];
    view.rerender(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenCalledTimes(2));
    await screen.findByText("$600.00");
  });

  it("#866 QA: la conciliación guardada sobrevive navegar A→B→A (la caché sirve el posguardado)", async () => {
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Observado (efectivo)"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    // Navigate away and back: the revisited period serves the SAVED
    // reconciliation, not the pre-save read (the bug showed «Cotejo
    // pendiente» and empty fields for a just-saved cotejo).
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText(/Vista preliminar|Mes concluido|Cierre registrado|Cerrado/);
    fireEvent.click(screen.getByRole("button", { name: "Mes siguiente" }));
    await screen.findByText("$500.00");
    fireEvent.click(await screen.findByRole("button", { name: "Revisar conciliación" }));
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());
    await waitFor(() => expect((screen.getByLabelText("Observado (efectivo)") as HTMLInputElement).value).toBe("300"));
    await waitFor(() => expect(screen.getByText(/diferencia −\$50\.00/i)).toBeTruthy());
    delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
  });

  it("#866 QA: una escritura externa del periodo invalida la caché montada", async () => {
    let externalChange: (() => void) | undefined;
    mocks.watchCloseEvidence = vi.fn((_storeId: string, _period: string, onChange: () => void) => {
      externalChange = onChange;
      return () => {};
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("$500.00");
    expect(mocks.loadCloseCore).toHaveBeenCalledTimes(1);
    // Another session seals this period (or saves its reconciliation) while
    // the screen stays mounted: the evidence watcher fires and the period is
    // revalidated with a fresh server-directed query round.
    expect(externalChange).toBeInstanceOf(Function);
    externalChange!();
    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenCalledTimes(2));
  });

  it("el cambio de tienda nunca reutiliza lecturas de otra tienda", async () => {
    const view = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("$500.00");
    mocks.activeStore = { ...mocks.activeStore, id: "s2" };
    view.rerender(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // The other store is a fresh, store-scoped query round.
    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.loadCloseCore).toHaveBeenLastCalledWith("s2"));
  });
});

it("#968 draws the registered-data result even when a piece's cost is missing", async () => {
  mocks.state.orders = [{ ...contractOrder, items: [{ ...contractOrder.items[0], cost: undefined }] }];
  render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
  expect(screen.getByLabelText("Distribución de las ventas en pesos mexicanos")).toBeTruthy();
  expect(screen.queryByLabelText("Origen de ventas acreditadas")).toBeNull();
  // venta y resultado: la cifra existe; el costo desconocido queda en el aviso consultable
  expect(screen.getAllByText("$500.00").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByRole("button", { name: "Revisar costo" })).toBeTruthy();
});

it("keeps the incomplete cost sheet traceable without claiming it reconciles", async () => {
  mocks.state.orders = [{ ...contractOrder, items: [{ ...contractOrder.items[0], cost: undefined }] }];
  render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  fireEvent.click(await screen.findByText("Costo de venta"));
  const sheet = screen.getByRole("dialog");
  expect(sheet).toHaveTextContent("Suma del detalle");
  // la línea sin costo conocido NO se publica como $0 fabricado: no hay fila
  expect(sheet).toHaveTextContent("0 contribuciones");
});

it("opens current validations without an authorization or another read", async () => {
  render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Ver validaciones" }));
  const sheet = screen.getByRole("dialog", { name: "Validaciones del periodo" });
  expect(sheet).toHaveTextContent("Si el mes terminara hoy");
  expect(within(sheet).queryByRole("button", { name: /^Cerrar / })).toBeNull();
  expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
  expect(mocks.loadCloseCore).toHaveBeenCalledTimes(1);
});

it("#880 preserves the pending queue and financial read across a read-only order visit", async () => {
  mocks.state.orders = [{ ...contractOrder, items: [{ ...contractOrder.items[0], cost: undefined }] }];
  const view = (suspended: boolean) => <ToastProvider><MonthlyCloseScreen suspended={suspended} /></ToastProvider>;
  const { rerender } = render(view(false));
  fireEvent.click(await screen.findByRole("button", {name: "Revisar costo"}));
  expect(screen.getByRole("dialog")).toBeTruthy();
  rerender(view(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(view(false));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(mocks.loadCloseCore).toHaveBeenCalledTimes(1);
  expect(mocks.watchCloseEvidence).toHaveBeenCalledTimes(1);
});

it("keeps the cut in its effective month when only its cost is unknown", async () => {
  mocks.state.pointOperations = [{
    id: "cut1", storeId: "s1", pointId: "point1", kind: "corte", confirmedBy: "u1",
    confirmedAt: currentMonthIso(10), effectiveDate: currentMonthIso(10).slice(0, 10),
    status: "pendiente_de_cobro",
    totals: {
      grossSaleCents: 400000, commissionCents: 0, netCents: 400000, soldCostCents: null,
      pendingCostUnits: 1, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: null, remainingUnits: 0,
    },
  }];
  render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Ver cortes" }));
  const sheet = screen.getByRole("dialog");
  expect(sheet).toHaveTextContent("cut1");
  expect(sheet).not.toHaveTextContent("periodo por determinar");
  expect(sheet).toHaveTextContent("sin costo conocido");
  fireEvent.click(within(sheet).getByRole("button", { name: "Cerrar" }));
  expect(screen.getByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS")).toBeTruthy();
  expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
});

describe("#904 point evidence in provisional results", () => {
  function showCut(overrides: Partial<NonNullable<PointOperation["totals"]>>) {
    mocks.state.orders = [];
    mocks.state.pointOperations = [{
      id: "cut904", storeId: "s1", pointId: "point1", kind: "corte", confirmedBy: "u1",
      confirmedAt: currentMonthIso(10), effectiveDate: currentMonthIso(10).slice(0, 10),
      status: "pendiente_de_cobro",
      totals: (() => {
        const base = {
          grossSaleCents: 400000, commissionCents: 0, netCents: 400000, soldCostCents: 160000,
          pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: null, remainingUnits: 0,
          ...overrides,
        };
        // The trusted callable writes consistent derived totals; keep the
        // fixture equally coherent when a base amount is overridden.
        if (overrides.commissionCents !== undefined && overrides.netCents === undefined
          && typeof base.grossSaleCents === "number") {
          base.netCents = base.grossSaleCents - overrides.commissionCents;
        }
        return base;
      })(),
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  }

  it("keeps the verified margin readable for a missing write-off (#968)", async () => {
    showCut({ writeOffCostCents: null, writeOffPendingUnits: 1 });
    await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    expect(screen.getByRole("button", { name: /Costo de venta/ })).toHaveTextContent("40.00%");
    expect(screen.getByRole("button", { name: /Margen bruto/ })).toHaveTextContent("60.00%");
    fireEvent.click(screen.getByRole("button", { name: /Gastos operativos/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Gastos operativos");
  });

  it("keeps expenses verified when only sold cost is missing (#968)", async () => {
    showCut({ soldCostCents: null, pendingCostUnits: 1, writeOffCostCents: 20000 });
    await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    expect(screen.getByRole("button", { name: /Margen bruto/ })).toHaveTextContent("100.00%");
    expect(screen.getByRole("button", { name: /Gastos operativos/ })).toHaveTextContent("5.00%");
    fireEvent.click(screen.getByRole("button", { name: "Ver cortes" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Costo de venta");
  });

  it("preserves the commission expense and the cut link for an unreadable write-off (#968)", async () => {
    showCut({ writeOffCostCents: Number.MAX_SAFE_INTEGER + 1, commissionCents: 12345 });
    await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    expect(screen.getByRole("button", { name: /Gastos operativos/ })).toHaveTextContent("−$123.45");
    fireEvent.click(screen.getByRole("button", { name: "Ver cortes" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Baja");
    expect(screen.getByRole("button", { name: "Ver corte" })).toBeTruthy();
  });

  it("keeps verified deductions and the result sheet when the sale is unreadable (#968)", async () => {
    showCut({ grossSaleCents: NaN });
    await screen.findByRole("button", { name: "Ver cortes" });
    expect(screen.getByRole("button", { name: /Costo de venta/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Resultado operativo/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Resultado operativo");
  });

  it("keeps the commission expense and the corte notice when both costs are missing (#968)", async () => {
    showCut({ soldCostCents: null, pendingCostUnits: 2, writeOffCostCents: null, writeOffPendingUnits: 1, commissionCents: 12345 });
    await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    expect(screen.getByRole("button", { name: /Costo de venta/ })).toBeTruthy();
    expect(screen.getByText(/3 piezas de corte sin costo/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Gastos operativos/ }));
    const sheet = screen.getByRole("dialog");
    expect(sheet).toHaveTextContent("Suma del detalle");
    expect(sheet).toHaveTextContent("Corte · 06:00:00");
    expect(sheet).toHaveTextContent("Comisión");
    fireEvent.click(within(sheet).getByRole("button", { name: /Ver corte/ }));
    expect(window.location.pathname + window.location.search).toBe("/ventas/puntos/point1?corte=cut904");
  });

  it.each([160000.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("keeps the result accessible for invalid cents %s", async value => {
    mocks.state.expenses = [{ id: "bad-date", storeId: "s1", amount: 10, date: "?", category: "operation", createdAt: "", updatedAt: "" }];
    showCut({ soldCostCents: value });
    await screen.findByText("RESULTADO OPERATIVO · CON DATOS REGISTRADOS");
    const result = screen.getByRole("button", { name: /Resultado operativo/ });
    fireEvent.click(result);
    expect(screen.getByRole("dialog")).toHaveTextContent("Resultado operativo");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar" }));
    fireEvent.click(screen.getByRole("button", { name: "Ver cortes" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("cut904");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("0 piezas");
    expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
  });
});

describe("#990 — un solo modal de desglose con pestañas", () => {
  const TABS = ["Ventas", "Costo", "Margen", "Gastos", "Resultado"];

  it("los cinco renglones de la fórmula abren el mismo modal con pestañas en orden de fórmula", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    const cases: Array<{ click: RegExp; title: string; tab: string; extra?: () => void }> = [
      { click: /Ventas de productos entregados/, title: "Ventas reconocidas", tab: "Ventas" },
      { click: /Costo de venta/, title: "Costo de venta", tab: "Costo",
        extra: () => expect(screen.getByLabelText(/Buscar por producto/)).toBeTruthy() },
      { click: /Margen bruto/, title: "Margen bruto", tab: "Margen" },
      { click: /Gastos operativos/, title: "Gastos operativos", tab: "Gastos" },
      { click: /Resultado operativo/, title: "Resultado operativo", tab: "Resultado" },
    ];
    for (const item of cases) {
      fireEvent.click(screen.getByRole("button", { name: item.click }));
      const dialog = screen.getByRole("dialog", { name: item.title });
      const tablist = within(dialog).getByRole("tablist", { name: "Desgloses del cierre" });
      expect(within(tablist).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(TABS);
      expect(within(tablist).getByRole("tab", { selected: true })).toHaveTextContent(item.tab);
      item.extra?.();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cerrar" }));
    }
  });

  it("cada pestaña preserva su propia búsqueda al cambiar entre pestañas", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    fireEvent.click(screen.getByRole("button", { name: /Ventas de productos entregados.*500/ }));
    const buscarEn = () => within(screen.getByRole("dialog")).getByLabelText(/Buscar por folio/);
    fireEvent.change(buscarEn(), { target: { value: "#O1" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("tab", { name: "Resultado" }));
    fireEvent.change(buscarEn(), { target: { value: "sin coincidencias" } });
    expect(screen.getByText("Subtotal filtrado").parentElement!.textContent).toContain("0.00");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("tab", { name: "Ventas" }));
    expect(buscarEn()).toHaveValue("#O1");
    expect(within(screen.getByRole("dialog")).getByText("#O1")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("tab", { name: "Resultado" }));
    expect(buscarEn()).toHaveValue("sin coincidencias");
  });

  it("la búsqueda por pestaña no cruza el cambio de periodo", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    fireEvent.click(screen.getByRole("button", { name: /Ventas de productos entregados/ }));
    fireEvent.change(within(screen.getByRole("dialog")).getByLabelText(/Buscar por folio/), { target: { value: "zzz" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar" }));
    // Cambio de mes: la vista del periodo nuevo nunca hereda la búsqueda.
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await screen.findByText("Ventas de productos entregados");
    fireEvent.click(screen.getByRole("button", { name: /Ventas de productos entregados/ }));
    expect(within(screen.getByRole("dialog")).getByLabelText(/Buscar por folio/)).toHaveValue("");
  });

  it("al volver de «Ver detalle» el modal reaparece en la pestaña guardada, sin fantasmas", async () => {
    const view = render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    fireEvent.click(screen.getByRole("button", { name: /Resultado operativo/ }));
    expect(screen.getByRole("dialog", { name: "Resultado operativo" })).toBeTruthy();
    view.unmount();
    markNavigatingFromPanel();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    expect(screen.getByRole("dialog", { name: "Resultado operativo" })).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByRole("tab", { selected: true })).toHaveTextContent("Resultado");
    // El flag es de un solo uso: un remount ordinario NO resucita el modal.
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("los subtítulos nombran los conceptos con las palabras de la gráfica", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Ventas de productos entregados");
    fireEvent.click(screen.getByRole("button", { name: /Margen bruto/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Ventas reconocidas − costo de venta, antes de gastos operativos");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar" }));
    fireEvent.click(screen.getByRole("button", { name: /Resultado operativo/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Ventas reconocidas − costo de venta − gastos operativos");
  });
});
