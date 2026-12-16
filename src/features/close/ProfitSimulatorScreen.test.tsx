// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { ProfitSimulatorScreen } from "./ProfitSimulatorScreen";

// #459/#867 — the SIMULATOR is a read-only what-if surface: the canonical
// engine, zero writes, zero authorization controls, always labeled as such.
// #867 adds the period selector, a labeled reference mode (sealed close when
// it exists) and compensation as a SECONDARY explicit scenario option.

const closesForStore = [
  { id: "c1", storeId: "s1", period: "2026-11", version: 1, authorizedByUid: "u_owner", authorizedAt: "2026-12-02T03:00:00.000Z", totals: { salesCents: 1174994, costCents: 501605, expensesCents: 99433, operatingResultCents: 573956, collectionsCents: 900000 } },
];
const currentPeriod = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
const offsetsToFixture = (() => {
  const [y, m] = currentPeriod.split("-").map(Number);
  return y * 12 + m - (2026 * 12 + 11);
})();

const mocks = vi.hoisted(() => ({
  state: { orders: [], expenses: [], customers: [] },
  activeStore: { id: "s1", name: "Tienda", type: "inventory_tiered" },
  draftOwnerId: "u_owner",
  loadClosesForStore: vi.fn(async () => closesForStore),
  authorizeMonthlyClose: vi.fn(),
  saveCloseReconciliation: vi.fn(),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ ...mocks, stateStatus: "ready" }) }));
vi.mock("../../app/firebase/firestoreData", () => ({
  loadClosesForStore: mocks.loadClosesForStore,
  authorizeMonthlyClose: mocks.authorizeMonthlyClose,
  saveCloseReconciliation: mocks.saveCloseReconciliation,
}));

function gotoFixturePeriod() {
  for (let i = 0; i < offsetsToFixture; i += 1) fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
}

describe("ProfitSimulatorScreen (#459 · #867)", () => {
  beforeEach(() => {
    mocks.loadClosesForStore.mockClear().mockResolvedValue(closesForStore);
    mocks.authorizeMonthlyClose.mockClear();
    mocks.saveCloseReconciliation.mockClear();
  });

  it("etiqueta permanente «Simulación, sin efectos» y SIN controles de autorizar/pagar", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    expect(screen.getAllByText(/Simulación, sin efectos/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/No autoriza ni realiza pagos/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: /Autorizar/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pagar/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar mes/i })).toBeNull();
  });

  it("mes en curso sin cierre: referencia desconocida, escenario manual inequívoco", async () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    expect(await screen.findByText(/Sin cierre autorizado de este periodo/i)).toBeTruthy();
    expect(screen.getByText(/escenario manual/i)).toBeTruthy();
    // Nothing pretends to be a reference figure: the result starts empty.
    expect((screen.getByLabelText(/Resultado del periodo/i) as HTMLInputElement).value).toBe("");
  });

  it("mes con cierre autorizado: precarga el resultado sellado etiquetado por origen/versión", async () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    await screen.findByText(/Sin cierre autorizado de este periodo/i);
    gotoFixturePeriod();
    await screen.findByText(/Cierre autorizado · versión 1/i);
    expect((screen.getByLabelText(/Resultado del periodo/i) as HTMLInputElement).value).toBe("5739.56");
    expect(screen.getByText(/Cierre autorizado · versión 1 · 2026-11/i)).toBeTruthy();
  });

  it("monto hipotético $1,000 sobre utilidad $1,000 → $500/$300/$200 (motor canónico #128)", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Resultado del periodo/i), { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText(/Monto hipotético/i), { target: { value: "1000" } });
    expect(screen.getAllByText("$500.00").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("$300.00").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("$200.00").length).toBeGreaterThanOrEqual(1);
  });

  it("utilidad $1,000 con pérdida previa $400 → base $600; y autorizar $400 deja $200 remanente (reparto parcial)", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Resultado del periodo/i), { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText(/Pérdida acumulada/i), { target: { value: "400" } });
    fireEvent.change(screen.getByLabelText(/Monto hipotético/i), { target: { value: "400" } });
    expect(screen.getAllByText(/\$600\.00/).length).toBeGreaterThanOrEqual(1); // base tras pérdidas
    expect(screen.getAllByText(/\$200\.00/).length).toBeGreaterThanOrEqual(1); // remanente
  });

  it("centavos exactos: 100.01 se reparte sin redondeo inventado (remanente absorbe el centavo)", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Resultado del periodo/i), { target: { value: "100.01" } });
    fireEvent.change(screen.getByLabelText(/Monto hipotético/i), { target: { value: "100.01" } });
    // 10001 cents floor to 5000/3000/2000; the largest-remainder cent goes to Fer.
    expect(screen.getAllByText(/\$50\.01/).length).toBeGreaterThanOrEqual(1); // Fer
    expect(screen.getAllByText(/\$30\.00/).length).toBeGreaterThanOrEqual(1); // Fondo
    expect(screen.getAllByText(/\$20\.00/).length).toBeGreaterThanOrEqual(1); // Inversionista
    expect(screen.getByText(/Remanente/).parentElement!.textContent).toMatch(/\$0\.00/);
  });

  it("datos incompletos: campos vacíos no inventan cifras (base y reparto en $0 sin cerrar nada)", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    expect(screen.getByText(/Base estimada/).parentElement!.textContent).toContain("$0.00");
    expect(screen.queryByRole("button", { name: /Autorizar/i })).toBeNull();
  });

  it("Restablecer devuelve la referencia (no deja el formulario vacío cuando hay cierre)", async () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    await screen.findByText(/Sin cierre autorizado de este periodo/i);
    gotoFixturePeriod();
    await screen.findByText(/Cierre autorizado · versión 1/i);
    const result = screen.getByLabelText(/Resultado del periodo/i) as HTMLInputElement;
    fireEvent.change(result, { target: { value: "999999" } });
    fireEvent.click(screen.getByRole("button", { name: /Restablecer/i }));
    expect(result.value).toBe("5739.56"); // back to the SEALED reference, never altered
  });

  it("#653/#867 — compensación de adeudo es OPCIÓN secundaria: sin deuda no aparece; con 200 → neto 300 y cero escrituras", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Resultado del periodo/i), { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText(/Monto hipotético/i), { target: { value: "1000" } });
    // No permanent field: the debt input only exists after opting in.
    expect(screen.queryByLabelText(/Deuda confirmada/i)).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /Compensación de adeudo/i }));
    fireEvent.change(screen.getByLabelText(/Deuda confirmada del titular/i), { target: { value: "200" } });
    expect(screen.getByText(/compensación contra deuda/i)).toBeTruthy();
    expect(screen.getAllByText(/\$200\.00/).length).toBeGreaterThanOrEqual(1); // compensado
    expect(screen.getByText(/neto a transferir/i).parentElement!.textContent).toMatch(/\$300\.00/);
    expect(screen.getByText(/saldo restante/i).parentElement!.textContent).toMatch(/\$0\.00/);
    expect(screen.getByText(/no registra depósito ni cambia la utilidad/i)).toBeTruthy();
    // Changing the scenario and resetting performs ZERO writes.
    fireEvent.click(screen.getByRole("button", { name: /Restablecer/i }));
    expect(mocks.authorizeMonthlyClose).not.toHaveBeenCalled();
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("la compensación se desactiva y desaparece del escenario", () => {
    render(<ToastProvider><ProfitSimulatorScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Resultado del periodo/i), { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText(/Monto hipotético/i), { target: { value: "1000" } });
    const toggle = screen.getByRole("checkbox", { name: /Compensación de adeudo/i });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText(/Deuda confirmada del titular/i), { target: { value: "200" } });
    expect(screen.getByText(/neto a transferir/i)).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText(/neto a transferir/i)).toBeNull();
    expect(screen.queryByLabelText(/Deuda confirmada/i)).toBeNull();
  });
});

const currentPeriodKey = closesForStore[0].period;

describe("#867 QA — la carga tardía no borra la captura", () => {
  it("un prefilled asíncrono posterior nunca sobrescribe lo que la operadora tecleó", async () => {
    let resolveLoad: (value: typeof closesForStore) => void = () => {};
    mocks.loadClosesForStore.mockClear().mockImplementation(() => new Promise((resolve) => { resolveLoad = resolve; }));
    render(<ProfitSimulatorScreen />);
    const field = screen.getByLabelText(/Resultado del periodo/);
    await waitFor(() => expect(field).toHaveValue(""));
    // The operator starts typing BEFORE the async load finishes.
    fireEvent.change(field, { target: { value: "8000" } });
    act(() => resolveLoad([{ id: "c-late", storeId: "s1", period: currentPeriodKey, version: 1, authorizedByUid: "u_owner", authorizedAt: "", totals: { salesCents: 0, costCents: 0, expensesCents: 0, operatingResultCents: 123456, collectionsCents: 0 } }]));
    await waitFor(() => expect(mocks.loadClosesForStore).toReturn());
    // Her capture survives the late arrival.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByLabelText(/Resultado del periodo/)).toHaveValue("8000");
  });
});
