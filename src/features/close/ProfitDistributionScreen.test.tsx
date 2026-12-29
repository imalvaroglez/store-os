// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { ProfitDistributionScreen } from "./ProfitDistributionScreen";

// #459 — REPARTO DE UTILIDADES (real): sobre un periodo CERRADO (#458), con
// resumen disponible, autorización exclusiva de la dueña sobre el monto que
// ella decide (≤ máximo) y el motor canónico 50/30/20 de #128. La simulación
// pura vive en su propia pantalla (#459 Simulador).

const mocks = vi.hoisted(() => ({
  state: { orders: [], expenses: [], customers: [], purchases: [] as never[], pointOperations: [] as never[] },
  activeStore: { id: "s1", name: "Tienda", type: "inventory_tiered", ownerUid: "u_owner" },
  draftOwnerId: "u_owner",
  stateStatus: "ready" as "ready" | "loading" | "error",
  loadClosesForStore: vi.fn(),
  loadProfitDistributions: vi.fn(),
  authorizeProfitDistribution: vi.fn(),
  loadStoreProfitDistributions: vi.fn(async () => []),
  loadCloseReconciliations: vi.fn(async () => []),
  loadOwnerLedgerEvents: vi.fn(async () => [] as never[]),
  payments: [] as never[],
  purchases: [],
  expenses: [],
  pointOperations: [],
  financial: { status: "ready", activatedAt: "2026-01-01T00:00:00.000Z", cardPayments: [] as never[] } as { status: "idle" | "loading" | "ready" | "error"; activatedAt?: string; cardPayments: never[] },
  loadFinancialPosition: vi.fn(async () => {}),}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ ...mocks, stateStatus: mocks.stateStatus }) }));
vi.mock("../../app/firebase/firestoreData", () => ({
  loadClosesForStore: mocks.loadClosesForStore,
  loadProfitDistributions: mocks.loadProfitDistributions,
  authorizeProfitDistribution: mocks.authorizeProfitDistribution,
  loadStoreProfitDistributions: mocks.loadStoreProfitDistributions,
  loadCloseReconciliations: mocks.loadCloseReconciliations,
  loadOwnerLedgerEvents: mocks.loadOwnerLedgerEvents,}));

const closeDoc = (period: string, resultCents: number, version = 1) => ({
  id: `s1__${period}__v${version}`, storeId: "s1", period, version,
  monthLabel: period, totals: { salesCents: 0, costCents: 0, expensesCents: 0, operatingResultCents: resultCents, collectionsCents: 0 },
  coverageComplete: true, fingerprint: "fp", state: "closed" as const,
  authorizedByUid: "u_owner", authorizedAt: "2026-12-01T00:00:00.000Z", createdBy: "u_owner", createdAt: "2026-12-01T00:00:00.000Z",
});

beforeEach(() => {
  cleanup();
  mocks.loadClosesForStore.mockReset().mockResolvedValue([closeDoc("2026-11", 300000)]);
  mocks.loadProfitDistributions.mockReset().mockResolvedValue([]);
  mocks.authorizeProfitDistribution.mockReset().mockResolvedValue({ id: "d1" });
  mocks.loadOwnerLedgerEvents.mockReset().mockResolvedValue([]);
});

describe("ProfitDistributionScreen (#459 reparto real)", () => {
  it("distingue el adeudo registrado de la reserva por ciclo que puede usar un estado confirmado", async () => {
    mocks.state.purchases = [{
      id: "card-purchase", storeId: "s1", date: "2026-11-10", totalConfirmed: 600,
      paymentMethod: "credit_card", lines: [], createdAt: "", updatedAt: "",
    }] as never[];
    mocks.loadCloseReconciliations.mockResolvedValue([{
      id: "s1__2026-11", storeId: "s1", period: "2026-11",
      cardStatement: { businessCents: 76000 },
    }] as never[]);

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByText("$760.00")).toBeTruthy();
    expect(await screen.findByText("Obligación pendiente por ciclos de tarjeta")).toBeTruthy();
    expect(screen.getByText(/la reserva de tarjeta toma el mayor entre cargos registrados y el importe de negocio confirmado en el estado de cuenta; resta los pagos registrados/i)).toBeTruthy();
    expect(screen.queryByText(/mismas cifras que Inicio/i)).toBeNull();
  });

  it("requiere un cierre oficial: sin snapshot cerrado lo explica y no ofrece autorizar", async () => {
    mocks.loadClosesForStore.mockResolvedValue([]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/no hay periodos con cierre oficial/i)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Revisar y autorizar/i })).toBeNull();
  });

  it("periodo cerrado: resumen disponible con la versión y el máximo por resultados", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    expect(screen.getAllByText(/\$3,000\.00/).length).toBeGreaterThanOrEqual(1); // utilidad del snapshot (resumen y hint)
    expect(await screen.findByText(/Máximo por resultados pendiente/i)).toBeTruthy();
    // Las lecturas válidas vacías confirman cero; no representan evidencia desconocida.
    expect(await screen.findByText(/Caja registrada/i)).toBeTruthy();
  });

  it("does not show a missing sealed result as zero or enable authorization", async () => {
    mocks.loadClosesForStore.mockResolvedValue([{
      ...closeDoc("2026-11", 300000),
      totals: { salesCents: 0, costCents: 0, expensesCents: 0, collectionsCents: 0 },
    }]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/Máximo por resultados pendiente/i)).toBeTruthy());
    expect(screen.getByText(/Máximo por resultados pendiente/i).parentElement?.textContent).toContain("No disponible");
    expect(screen.getByText(/falta el resultado del periodo/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
  });

  it("keeps the pending cap unknown and blocks authorization when period history fails", async () => {
    mocks.loadProfitDistributions.mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/no se pudo consultar el historial de repartos de este periodo/i)).toBeTruthy();
    expect(screen.queryByText(/Máximo por resultados pendiente/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Reintentar consulta del historial/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeEnabled());
  });

  it("la dueña autoriza $400 sobre $3,000 → $200/$120/$80 y $2,600 remanente; con confirmación explícita", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "400" } });
    expect(screen.getByText("$200.00")).toBeTruthy();
    expect(screen.getByText("$120.00")).toBeTruthy();
    expect(screen.getByText("$80.00")).toBeTruthy();
    expect(screen.getByText(/\$2,600\.00/)).toBeTruthy(); // remanente sin autorizar
    // #459 r5: autorizar dinero exige confirmación — el botón solo abre la
    // revisión; NADA se escribe sin el «Autorizar» explícito.
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
    expect(screen.getByText(/Autorizar reparto/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(1));
    const doc = mocks.authorizeProfitDistribution.mock.calls[0][0];
    expect(doc.authorizedAmountCents).toBe(40000);
    expect(doc.split).toEqual({ ferCents: 20000, oliviaCents: 12000, investorCents: 8000 });
    expect(doc.period).toBe("2026-11");
  });

  it("#459 r5: cancelar la revisión NO autoriza nada", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("si falla la lectura del historial, conserva el estado desconocido y bloquea iniciar el reparto; permite reintentar", async () => {
    mocks.loadProfitDistributions.mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/no se pudo consultar el historial de repartos/i)).toBeTruthy();
    const amount = screen.getByLabelText(/Importe a autorizar/i);
    fireEvent.change(amount, { target: { value: "100" } });
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
    expect(screen.queryByText(/Máximo por resultados pendiente/i)).toBeNull();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Reintentar consulta/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeEnabled());
    expect(mocks.loadProfitDistributions).toHaveBeenCalledTimes(2);
  });

  it("al cambiar de periodo no presenta el historial anterior si la nueva consulta falla", async () => {
    mocks.loadClosesForStore.mockResolvedValue([closeDoc("2026-10", 120000), closeDoc("2026-11", 300000)]);
    mocks.loadProfitDistributions
      .mockResolvedValueOnce([{
        id: "nov-dist", storeId: "s1", period: "2026-11", closeId: "s1__2026-11__v1",
        authorizedAmountCents: 40000, split: { ferCents: 20000, oliviaCents: 12000, investorCents: 8000 },
        status: "authorized", authorizedByUid: "u_owner", authorizedAt: "2026-12-02T00:00:00.000Z",
        createdBy: "u_owner", createdAt: "2026-12-02T00:00:00.000Z",
      }])
      .mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Historial del periodo/i)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Periodo cerrado/i), { target: { value: "2026-10" } });
    expect(await screen.findByText(/No se pudo consultar el historial de repartos de este periodo/i)).toBeTruthy();
    expect(screen.queryByText(/Historial del periodo/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
  });

  it("si falla la relectura previa a persistir, cierra la revisión y vuelve a bloquear", async () => {
    mocks.loadProfitDistributions.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Máximo por resultados pendiente/i)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    expect(await screen.findByText(/No se pudo consultar el historial de repartos/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Autorizar" })).toBeNull();
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
  });

  it("descarta una revisión abierta cuando falla la consulta del periodo seleccionado", async () => {
    mocks.loadClosesForStore.mockResolvedValue([closeDoc("2026-10", 120000), closeDoc("2026-11", 300000)]);
    mocks.loadProfitDistributions.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Máximo por resultados pendiente/i)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    expect(screen.getByText(/Autorizar reparto/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Periodo cerrado/i), { target: { value: "2026-10" } });
    expect(await screen.findByText(/No se pudo consultar el historial de repartos/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Autorizar" })).toBeNull();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("ya autorizado descuenta del máximo: $3,000 − $400 previos → máximo $2,600 visible", async () => {
    mocks.loadProfitDistributions.mockResolvedValue([{
      id: "d0", storeId: "s1", period: "2026-11", closeId: "s1__2026-11__v1",
      authorizedAmountCents: 40000, split: { ferCents: 20000, oliviaCents: 12000, investorCents: 8000 },
      status: "authorized", authorizedByUid: "u_owner", authorizedAt: "2026-12-02T00:00:00.000Z",
      createdBy: "u_owner", createdAt: "2026-12-02T00:00:00.000Z",
    }]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Utilidad ya autorizada/i)).toBeTruthy());
    expect(screen.getAllByText(/\$2,600\.00/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Historial del periodo/i)).toBeTruthy();
  });

  it("pérdida previa compensa la base antes del máximo (motor #128)", async () => {
    mocks.loadClosesForStore.mockResolvedValue([
      closeDoc("2026-10", -100000),
      closeDoc("2026-11", 300000),
    ]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Pérdidas previas compensadas/i)).toBeTruthy());
    expect(screen.getByText(/−\$1,000\.00/)).toBeTruthy();
    expect(screen.getAllByText(/\$2,000\.00/).length).toBeGreaterThanOrEqual(1); // base/máximo
  });

  it("no es la dueña: consulta sin CTA de autorización", async () => {
    mocks.draftOwnerId = "u_other";
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Solo la dueña/i)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Revisar y autorizar/i })).toBeNull();
    mocks.draftOwnerId = "u_owner";
  });

  it("versiones coexisten (v1/v2): la pérdida del periodo cuenta UNA vez y manda v2 (#202)", async () => {
    mocks.loadClosesForStore.mockReset().mockResolvedValue([
      closeDoc("2026-10", -100000, 1),
      closeDoc("2026-10", -100000, 2), // reapertura: misma pérdida, versión nueva
      closeDoc("2026-11", 300000),
    ]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Pérdidas previas compensadas/i)).toBeTruthy());
    expect(screen.getAllByText(/−\$1,000\.00/).length).toBeGreaterThanOrEqual(1); // UNA vez, no dos
    expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy(); // noviembre v1 (único)
  });
});


describe("#459 r6 — ciclo de vida del intento en la UI", () => {
  it("cada revisión acuña un intentId nuevo; el reintento de la MISMA revisión lo conserva", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "400" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(1));
    const first = mocks.authorizeProfitDistribution.mock.calls[0][0].intentId;
    expect(first).toBeTruthy();
    // Una NUEVA revisión (tras éxito el importe se limpia): nuevo intento —
    // nunca absorbe un importe distinto con la identidad del anterior.
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "600" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(2));
    expect(mocks.authorizeProfitDistribution.mock.calls[1][0].intentId).not.toBe(first);
    expect(mocks.authorizeProfitDistribution.mock.calls[1][0].authorizedAmountCents).toBe(60000);
  });
});

describe("#219 — contratos de captura del Reparto (auditoría Cierre/Reparto)", () => {
  it("rechaza un importe a autorizar con fracción menor al centavo — nunca redondeo silencioso en dinero real", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    const field = screen.getByLabelText(/Importe a autorizar/i);
    fireEvent.change(field, { target: { value: "100.001" } });
    expect(await screen.findByText(/pesos con centavos \(máximo dos decimales\)/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Revisar y autorizar reparto/i })).toBeDisabled();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("un importe grande válido de dos decimales se autoriza sin fricción (regresión de magnitud)", async () => {
    mocks.loadClosesForStore.mockResolvedValue([closeDoc("2026-11", 30000000)]); // $300,000 disponibles
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "131072.02" } });
    expect(screen.queryByText(/máximo dos decimales/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Revisar y autorizar reparto/i })).toBeEnabled();
  });
});

describe("#632 r2 — liquidez y obligaciones visibles en el reparto", () => {
  beforeEach(() => {
    cleanup();
    mocks.loadClosesForStore.mockReset().mockResolvedValue([closeDoc("2026-11", 300000)]);
    mocks.loadProfitDistributions.mockReset().mockResolvedValue([]);
    mocks.authorizeProfitDistribution.mockReset().mockResolvedValue({ id: "d1" });
  mocks.loadOwnerLedgerEvents.mockReset().mockResolvedValue([]);
    mocks.loadStoreProfitDistributions.mockReset().mockResolvedValue([]);
    mocks.loadCloseReconciliations.mockReset().mockResolvedValue([]);
    mocks.state.purchases = [];
    mocks.state.pointOperations = [];
    mocks.financial = { status: "ready", activatedAt: "2026-01-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [];
  });

  it("muestra caja, obligación de tarjeta y repartos comprometidos con el mismo límite que Inicio", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1, cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    mocks.loadStoreProfitDistributions.mockResolvedValue([
      { id: "d1", intentId: "i1", storeId: "s1", period: "2026-10", closeId: "c1", authorizedAmountCents: 70000,
        split: { ferCents: 35000, oliviaCents: 21000, investorCents: 14000 }, status: "authorized",
        authorizedByUid: "u_owner", authorizedAt: "", createdBy: "u_owner", createdAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Caja registrada/)).toBeTruthy();
    expect(screen.getAllByText(/Obligación de tarjeta pendiente/).length).toBeGreaterThanOrEqual(1); // fila + restricción
    expect(screen.getAllByText(/comprometidos/).length).toBeGreaterThanOrEqual(1);
    // $1,000 caja − $800 tarjeta − $700 comprometidos → $0 sugerido.
    expect(screen.getAllByText(/\$0\.00/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Para repartir se sugiere hasta/)).toBeTruthy();
  });

  it("muestra en Reparto el ciclo estimado y la fecha límite confirmada", async () => {
    mocks.loadCloseReconciliations.mockResolvedValueOnce([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1,
        cardStatement: { businessCents: 80000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Corte nominal 2026-11 \(estimada\) · Fecha límite 2026-12-15/)).toBeTruthy();
  });

  it("#980: nombra el próximo vencimiento con fecha confirmada y su reserva", async () => {
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1,
        cardStatement: { businessCents: 80000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Caja registrada/)).toBeTruthy();
    const row = screen.getByText("Próximo vencimiento").parentElement!;
    // La reserva cubre el CONFIRMADO ($800) aunque los tickets sumen $500.
    expect(row.textContent).toContain("15 dic 2026 (confirmada)");
    expect(row.textContent).toContain("$800.00");
  });

  it("#980: sin fecha confirmada el próximo vencimiento nombra el corte nominal", async () => {
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1,
        cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Caja registrada/)).toBeTruthy();
    const row = screen.getByText("Próximo vencimiento").parentElement!;
    // Nunca un día inventado: el periodo nominal con «fecha por confirmar».
    expect(row.textContent).toContain("corte 2026-11 · fecha por confirmar");
    expect(row.textContent).toContain("$800.00");
  });

  it("reserva una confirmación agregada histórica sin tickets antes de mostrar el máximo de reparto", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-10", storeId: "s1", period: "2026-10", revision: 1, cardStatement: { businessCents: 70000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect((await screen.findAllByText(/Obligación de tarjeta pendiente/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("$700.00")).toBeTruthy();
    expect(screen.getByText(/Para repartir se sugiere hasta/)).toBeTruthy();
    expect(screen.getByText("$300.00")).toBeTruthy();
  });

  it("la revisión nombra el exceso sobre el efectivo libre sugerido antes de autorizar", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1, cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await screen.findByText(/¿Cuánto desea autorizar\?/);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "800" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar reparto/ }));
    // Caja $1,000 − obligación de tarjeta $800 = $200 libres; autorizar $800
    // excede por $600 y la revisión lo nombra antes de Autorizar.
    await waitFor(() =>
      expect(screen.getAllByText((_, element) =>
        element?.tagName === "P" && !!element.textContent?.includes("Supera el efectivo libre sugerido por") && !!element.textContent?.includes("$600.00")).length
      ).toBeGreaterThan(0));
    expect(screen.getByRole("button", { name: "Autorizar" })).toBeTruthy();
  });

  it("no presenta caja libre cuando falla la lectura de obligaciones o repartos comprometidos", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 700, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockRejectedValueOnce(new Error("offline"));
    mocks.loadStoreProfitDistributions.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo verificar la disponibilidad/i);
    expect(screen.queryByText(/para repartir se sugiere hasta/i)).toBeNull();
  });

  it("no permite autorizar otro reparto si no se pudo leer el historial ya autorizado", async () => {
    mocks.loadProfitDistributions.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByText(/no se pudo cargar el historial de repartos/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
  });

  it("bloquea abrir el reparto si falla solo una lectura financiera indispensable", async () => {
    mocks.loadCloseReconciliations.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo verificar la disponibilidad/i);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("vuelve a leer compromisos y conciliaciones al confirmar; si falla no escribe el reparto", async () => {
    mocks.loadStoreProfitDistributions.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    mocks.loadCloseReconciliations.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));

    expect(await screen.findByText(/no se pudo verificar la disponibilidad\. No se autorizó el reparto/i)).toBeTruthy();
    expect(mocks.loadStoreProfitDistributions).toHaveBeenCalledTimes(2);
    expect(mocks.loadCloseReconciliations).toHaveBeenCalledTimes(2);
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });
});

describe("#653 — compensación contra saldos por cobrar confirmados", () => {
  const ledgerWithDebt = [{
    id: "c1", storeId: "s1", kind: "personal_charge_covered", counterpartyId: "olivia-op",
    amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo personal", originRef: "src-1",
    createdAt: "2026-11-05T00:00:00.000Z", createdBy: "u_owner",
  }];
  const ledgerTwoParties = [
    ...ledgerWithDebt,
    {
      id: "c2", storeId: "s1", kind: "personal_charge_covered", counterpartyId: "otra",
      amountCents: 30000, economicDate: "2026-11-06", concept: "Cargo ajeno", originRef: "src-3",
      createdAt: "2026-11-06T00:00:00.000Z", createdBy: "u_owner",
    },
  ];

  async function openReview() {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    const field = screen.getByLabelText(/Importe a autorizar/i);
    fireEvent.change(field, { target: { value: "1000" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: /Autorizar reparto/i })).toBeTruthy());
  }

  it("ofrece elecciones solo con evidencia confirmada y muestra el desglose exacto", async () => {
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerWithDebt as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: "olivia-op" };
    await openReview();
    expect(await screen.findByText(/Compensación contra saldos por cobrar confirmados/i)).toBeTruthy();
    const select = screen.getAllByLabelText(/Compensar deuda de/i)[0];
    fireEvent.change(select, { target: { value: "olivia-op" } });
    // bruto Fer $500 − compensado $200 = neto $300 · deuda restante $0
    await waitFor(() => expect(screen.getByText(/Fer: bruto \$500\.00 − compensado \$200\.00 = neto a transferir \$300\.00 · saldo por cobrar restante \$0\.00/i)).toBeTruthy());
    expect(screen.getByText(/Total compensado \$200\.00 · total neto a transferir \$800\.00/i)).toBeTruthy();
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });

  it("autorizar envía las elecciones de compensación al callable", async () => {
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerWithDebt as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: "olivia-op" };
    // Caja suficiente para el neto a transferir ($800): un cobro de punto de
    // venta registrado tras la activación financiera.
    mocks.state.pointOperations = [{
      id: "cobro-1", storeId: "s1", kind: "cobro", date: "2026-11-20", amountCents: 100000,
    }] as never[];
    await openReview();
    fireEvent.change(screen.getAllByLabelText(/Compensar deuda de/i)[0], { target: { value: "olivia-op" } });
    await waitFor(() => expect(screen.getByText(/Total compensado/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Autorizar$/i }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalled());
    const payload = mocks.authorizeProfitDistribution.mock.calls[0][0];
    expect(payload.compensations).toEqual([{ shareKey: "ferCents", counterpartyId: "olivia-op", amountCents: 20000 }]);
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });

  it("B1 — sólo el titular registrado se ofrece; una elección cruzada es imposible en la UI", async () => {
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerTwoParties as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: "olivia-op" };
    await openReview();
    // La participación de Fer SOLO ofrece a su titular; "otra" (con deuda) no aparece.
    const ferSelect = screen.getAllByLabelText(/Compensar deuda de/i)[0] as HTMLSelectElement;
    const optionValues = [...ferSelect.options].map((option) => option.value);
    expect(optionValues).toEqual(["", "olivia-op"]);
    expect(optionValues).not.toContain("otra");
    // Las participaciones sin titular registrado explican y no ofrecen selección.
    expect(screen.getAllByText(/Titular no registrado: registra quién recibe esta participación en Tienda → Administrar tienda → «Reparto — titulares de participación»/i)).toHaveLength(2);
    expect(screen.getAllByLabelText(/Compensar deuda de/i)).toHaveLength(1);
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });

  it("B1 negativa — sin titular registrado ninguna participación es compensable", async () => {
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerTwoParties as never[]);
    await openReview();
    expect(screen.queryByLabelText(/Compensar deuda de/i)).toBeNull();
    expect(screen.getAllByText(/Titular no registrado/i)).toHaveLength(3);
  });

  it("sin evidencia legible: desconocido, no cero — sin elecciones y sin bloquear lo demás", async () => {
    mocks.loadOwnerLedgerEvents.mockRejectedValue(new Error("read failed"));
    await openReview();
    expect(await screen.findByText(/No se pudo leer el historial de cuentas por cobrar: desconocido, no cero/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Compensar deuda de/i)).toBeNull();
  });

  it("liquidez efectiva insuficiente bloquea el botón Autorizar", async () => {
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerWithDebt as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: "olivia-op" };
    // Caja baja: $100 registrados frente a $800 netos a transferir.
    mocks.state.purchases = [];
    mocks.loadStoreProfitDistributions.mockResolvedValue([]);
    // La posición se deriva de payments/financial; sin cobros registrados la
    // caja es $0 frente a $800 netos a transferir.
    mocks.state.pointOperations = [];
    await openReview();
    fireEvent.change(screen.getAllByLabelText(/Compensar deuda de/i)[0], { target: { value: "olivia-op" } });
    await waitFor(() => expect(screen.getByText(/Capacidad:/i)).toBeTruthy());
    expect(screen.getByText(/— bloqueado/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Autorizar$/i })).toBeDisabled();
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });

  // #653 BLQ-2 (devolución Testing 13-dic): a callable rejection must surface
  // its OWN message — never the generic availability error that hides it.
  it("BLQ-2 — el rechazo del callable muestra su mensaje fiel, no un error falso de disponibilidad", async () => {
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerWithDebt as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: "olivia-op" };
    mocks.state.pointOperations = [{
      id: "cobro-1", storeId: "s1", kind: "cobro", date: "2026-11-20", amountCents: 100000,
    }] as never[];
    mocks.authorizeProfitDistribution.mockRejectedValueOnce(new Error("Solo el mismo titular de la participación puede compensar su deuda."));
    await openReview();
    fireEvent.change(screen.getAllByLabelText(/Compensar deuda de/i)[0], { target: { value: "olivia-op" } });
    await waitFor(() => expect(screen.getByText(/Total compensado/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Autorizar$/i }));
    expect((await screen.findAllByText(/Solo el mismo titular de la participación puede compensar su deuda\.?/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No se pudo verificar la disponibilidad/i)).toBeNull();
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });

  // #653 BLQ-3: raw Firebase UIDs are never shown where a readable
  // convention exists (DESIGN.md:50).
  it("BLQ-3 — el titular se muestra legible («Miembro …»), no como UID crudo", async () => {
    const longUid = "u3Xb9QwErTyUiOpAsDfGh1";
    mocks.loadOwnerLedgerEvents.mockResolvedValue(ledgerWithDebt as never[]);
    (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders = { ferCents: longUid };
    await openReview();
    // El titular registrado no tiene deuda confirmada → fila explicativa con
    // la etiqueta legible, nunca el UID crudo.
    expect(await screen.findByText(new RegExp(`Sin deuda por cobrar confirmada del titular Miembro ${longUid.slice(0, 8)}\\.`))).toBeTruthy();
    expect(screen.queryByText(new RegExp(longUid))).toBeNull();
    delete (mocks.activeStore as { distributionHolders?: unknown }).distributionHolders;
  });
});
