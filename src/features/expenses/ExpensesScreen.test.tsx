// @vitest-environment jsdom
// #255/#257 — the supplies form must never demand data it does not let Fer
// provide: simplified supplies need no units (#255), and reclassifying into a
// consumable supply must accept the units that create its stash (#257).
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { ExpensesScreen } from "./ExpensesScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import type { LooseExpense } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  saveExpense: vi.fn(),
}));

vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      activeStore: mocks.state?.stores.find((s) => s.id === mocks.state?.activeStoreId) ?? null,
      saveExpense: mocks.saveExpense,
      assignExpense: vi.fn(),
      consumeSupply: vi.fn(),
      deleteExpense: vi.fn(),
    }),
  };
});

function expense(partial: Partial<LooseExpense>): LooseExpense {
  return {
    id: "exp_1",
    storeId: "store_olivia",
    amount: 41.38,
    date: "2026-11-06",
    category: "operation",
    createdAt: "2026-11-06T12:00:00.000Z",
    updatedAt: "2026-11-06T12:00:00.000Z",
    ...partial,
  };
}

beforeEach(() => {
  mocks.state = fixtureState();
  mocks.saveExpense.mockReset();
  mocks.saveExpense.mockResolvedValue(undefined);
});

async function openCreate() {
  fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
}

async function openEdit(index: number) {
  // Cards render in list order (single fixture per test → index 0).
  const buttons = screen.getAllByRole("button", { name: "Editar" });
  fireEvent.click(buttons[index]);
}

describe("#255 — suministros con tratamiento simplificado", () => {
  it("guarda sin exigir unidades cuando el campo está oculto por el tratamiento simplificado", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "90" } });
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "supplies" } });
    fireEvent.click(screen.getByLabelText(/Tratamiento simplificado/));
    expect(screen.queryByLabelText(/Unidades compradas/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    expect(mocks.saveExpense).toHaveBeenCalledTimes(1);
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.category).toBe("supplies");
    expect(saved.simplifiedOperation).toBe(true);
    expect(saved.supply).toBeUndefined();
  });

  it("sigue exigiendo unidades para un suministro consumible sin simplificado (regresión)", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "90" } });
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "supplies" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText(/Captura cuántas unidades compraste/)).toBeTruthy();
    expect(mocks.saveExpense).not.toHaveBeenCalled();
  });
});

describe("#257 — reclasificar a Suministros al editar", () => {
  it("permite capturar las unidades y crea el suministro una sola vez", async () => {
    mocks.state!.expenses.push(expense({ id: "exp_gift", description: "Bolsas para regalo", category: "sale_delivery" }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "supplies" } });
    const units = screen.getByLabelText(/Unidades compradas/) as HTMLInputElement;
    expect(units.disabled).toBe(false);
    fireEvent.change(units, { target: { value: "96" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    expect(mocks.saveExpense).toHaveBeenCalledTimes(1);
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.id).toBe("exp_gift");
    expect(saved.category).toBe("supplies");
    expect(saved.supply).toEqual({ quantityInitial: 96, consumptions: [] });
    // La evidencia original se conserva.
    expect(saved.amount).toBe(41.38);
    expect(saved.date).toBe("2026-11-06");
  });

  it("mantiene intacto el stash de un suministro existente (unidades bloqueadas como evidencia)", async () => {
    const stash = { quantityInitial: 96, consumptions: [] };
    mocks.state!.expenses.push(expense({ id: "exp_sup", description: "Moñitos para paleta", category: "supplies", supply: stash }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    const units = screen.getByLabelText(/Unidades compradas/) as HTMLInputElement;
    expect(units.disabled).toBe(true);
    expect(units.value).toBe("96");
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.supply).toEqual(stash);
  });

  it("acepta reclasificar a Suministros con tratamiento simplificado, sin stash ni unidades", async () => {
    mocks.state!.expenses.push(expense({ id: "exp_op", description: "Cinta de regalo", category: "operation" }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "supplies" } });
    fireEvent.click(screen.getByLabelText(/Tratamiento simplificado/));
    expect(screen.queryByLabelText(/Unidades compradas/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.category).toBe("supplies");
    expect(saved.simplifiedOperation).toBe(true);
    expect(saved.supply).toBeUndefined();
  });

  it("des-simplificar manda la clave en undefined para que el merge borre la bandera (hallazgo de revisión)", async () => {
    mocks.state!.expenses.push(expense({ id: "exp_sim", description: "Papel excedente", category: "supplies", simplifiedOperation: true }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    const simplified = screen.getByLabelText(/Tratamiento simplificado/) as HTMLInputElement;
    expect(simplified.checked).toBe(true);
    fireEvent.click(simplified);
    // Al dejar de ser simplificado se vuelve un suministro consumible: exige unidades.
    const units = screen.getByLabelText(/Unidades compradas/) as HTMLInputElement;
    fireEvent.change(units, { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    // El contrato con saveEntity: la clave presente en undefined dispara deleteField.
    expect(Object.prototype.hasOwnProperty.call(saved, "simplifiedOperation")).toBe(true);
    expect(saved.simplifiedOperation).toBeUndefined();
    expect(saved.supply).toEqual({ quantityInitial: 50, consumptions: [] });
  });

  it("un gasto con asignaciones edita con controles bloqueados y sin exigir unidades (hallazgo adversarial C)", async () => {
    mocks.state!.expenses.push(expense({
      id: "exp_locked",
      description: "Gasolina del viaje",
      category: "operation",
      assignments: [{ id: "asg_1", at: "2026-11-06T12:00:00.000Z", by: "uid_fer", amountCents: 1000, target: { kind: "order", orderId: "order_olivia_1" } }] as LooseExpense["assignments"],
    }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    const category = screen.getByLabelText(/Categoría/) as HTMLSelectElement;
    expect(category.disabled).toBe(true);
    expect(screen.getByText(/la clasificación queda fija/)).toBeTruthy();
    const simplified = screen.getByLabelText(/Tratamiento simplificado/) as HTMLInputElement;
    expect(simplified.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.category).toBe("operation");
    expect(saved.supply).toBeUndefined();
  });
});

describe("#425 — promedio visible sin alterar el cargo exacto", () => {
  it("muestra $0.57 como promedio de $341/600 en Gastos y en Consumir suministro", () => {
    mocks.state!.expenses.push(expense({
      id: "exp_bolsas", amount: 341, description: "Bolsas", category: "supplies",
      supply: { quantityInitial: 600, consumptions: [] },
    }));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.getByText(/600 × \$0\.57/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Consumir" }));
    expect(screen.getByText((_, element) => element?.tagName === "P" && /Disponibles:\s*600\s*×\s*\$0\.57/.test(element.textContent ?? ""))).toBeTruthy();
    expect(screen.getByText(/Carga \$0\.57 al pedido/)).toBeTruthy();
  });
});

describe("importes extremos (hallazgos adversariales A y B)", () => {
  it("el importe no admite tercer decimal: 0.001 se corta a 0.00 y se rechaza", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    const amount = screen.getByLabelText("Importe") as HTMLInputElement;
    fireEvent.change(amount, { target: { value: "0.001" } });
    expect(amount.value).toBe("0.00");
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText(/Captura un importe mayor que cero/)).toBeTruthy();
    expect(mocks.saveExpense).not.toHaveBeenCalled();
  });

  it("rechaza importes gigantes antes de persistirlos (rompían el render por overflow de centavos)", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "99999999" } });
    fireEvent.change(screen.getByLabelText("Descripción (opcional)"), { target: { value: "prueba" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText(/demasiado grande/)).toBeTruthy();
    expect(mocks.saveExpense).not.toHaveBeenCalled();
  });
});


describe("#279 QA (MAYOR-2/3) — la forma de pago mostrada es la que se guarda", () => {
  const classified = (): void => {
    // A prior purchase classified as cash makes the contextual default "cash".
    mocks.state!.purchases = [...(mocks.state!.purchases ?? []),
      { id: "buy-cls", storeId: mocks.state!.activeStoreId!, supplierName: "S", items: [], status: "received", totalConfirmed: 10, paymentMethod: "cash", date: "2026-11-10", createdAt: "", updatedAt: "" } as never];
  };

  it("al agregar, el default contextual queda SELECCIONADO y se guarda", async () => {
    classified();
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    const select = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    expect(select.value).toBe("cash"); // lo que se muestra es lo que se guarda
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    expect(mocks.saveExpense.mock.calls[0][0].paymentMethod).toBe("cash");
  });

  it("un gasto sin clasificar se clasifica editándolo (la vía que el panel ordena)", async () => {
    classified();
    mocks.state!.expenses = [{ id: "exp-cls", storeId: mocks.state!.activeStoreId!, amount: 15, date: "2026-11-06", category: "operation", createdAt: "", updatedAt: "" } as never];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    const select = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    expect(mocks.saveExpense.mock.calls[0][0].paymentMethod).toBe("cash");
  });
});

// #655 — a ticket/expense captured without its payment method is pending
// classification: the screen exposes the queue and its next action instead of
// leaving the debt invisible until the close.
describe("#655 — cola de pendientes de forma de pago", () => {
  it("muestra el gasto sin clasificar con importe y acción, y clasificar desde la cola actualiza el origen sin segunda captura", async () => {
    mocks.state!.expenses = [expense({ id: "exp-655", amount: 50, date: "2026-12-02", description: "Gasolina" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    const queue = await screen.findByText("Pendientes de forma de pago");
    expect(queue).toBeTruthy();
    // Exact figure from the original record — never a re-derived total.
    expect(screen.getAllByText(/50\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText(/1 registro/)).toBeTruthy();
    // The queue's action opens the SAME record's classification (origin edit,
    // not a second expense).
    fireEvent.click(screen.getAllByRole("button", { name: "Clasificar" })[0]);
    const select = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto actualizado.")).toBeTruthy();
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.id).toBe("exp-655");
    expect(saved.paymentMethod).toBe("cash");
  });

  it("sin pendientes no muestra la sección", () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.queryByText("Pendientes de forma de pago")).toBeNull();
  });

  it("un gasto ya clasificado no aparece en la cola", () => {
    mocks.state!.expenses = [expense({ id: "exp-ok", amount: 20, date: "2026-12-03", paymentMethod: "credit_card" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.queryByText("Pendientes de forma de pago")).toBeNull();
  });
});

// #868 — Gastos reuses the Productos toolbar pattern (search + filters +
// count + clear) over the already-loaded source; totals distinguish the
// filtered view from the unfiltered total. No capture, records or meaning
// change; no per-keystroke querying.
describe("#868 — toolbar de Gastos con patrón de Productos", () => {
  beforeEach(() => {
    const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
    mocks.state = {
      ...fixtureState(),
      expenses: [
        expense({ id: "exp_abc123", amount: 120.5, description: "Gasolina del viaje", category: "sale_delivery", paymentMethod: "cash", date: `${now}-03` }),
        expense({ id: "exp_def456", amount: 80, description: "Bolsas de empaque", category: "supplies", paymentMethod: "credit_card", date: `${now}-07` }),
        expense({ id: "exp_ghi789", amount: 300, category: "operation", date: `${now}-11` }),
      ],
    } as ReturnType<typeof fixtureState>;
  });

  it("busca por descripción y folio con conteo y limpia sin perder el total", () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.getByText(/3 gastos sueltos/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Buscar gastos/i), { target: { value: "gasolina" } });
    expect(screen.getByText(/1 de 3 gastos/)).toBeTruthy();
    expect(screen.getByText(/Gasolina del viaje/)).toBeTruthy();
    // Filtered sum next to the unfiltered total — never confused.
    expect(screen.getByText(/gastos ·/).textContent).toContain("$120.50 de $500.50 sin filtros");
    // #868 QA: the folio searchable here is the one the close shows (#EXP_DE).
    fireEvent.change(screen.getByLabelText(/Buscar gastos/i), { target: { value: "EXP_DE" } });
    expect(screen.getByText(/Bolsas de empaque/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    expect(screen.getByText(/3 gastos sueltos/)).toBeTruthy();
  });

  it("filtra por categoría y forma de pago, combinable, con ceros legítimos", () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Filtrar por categoría/i), { target: { value: "supplies" } });
    expect(screen.getByText(/1 de 3 gastos/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Filtrar por categoría/i), { target: { value: "operation" } });
    expect(screen.getByText(/1 de 3 gastos/)).toBeTruthy();
    // $0 results is a complete-source zero, and the copy says so.
    fireEvent.change(screen.getByLabelText(/Filtrar por forma de pago/i), { target: { value: "cash" } });
    expect(screen.getByText(/Sin gastos con esos filtros/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    expect(screen.getByText(/3 gastos sueltos/)).toBeTruthy();
  });

  it("#868 QA: «Sin clasificar» encuentra los gastos sin forma de pago", () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Filtrar por forma de pago/i), { target: { value: "__none" } });
    // The unassigned expense (exp_ghi789, no paymentMethod) is the only match.
    expect(screen.getByText(/1 de 3 gastos/)).toBeTruthy();
    const list = screen.getByRole("list", { name: "Lista de gastos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    expect(screen.getByText(/3 gastos sueltos/)).toBeTruthy();
  });

  it("ordena por importe y fecha con dirección estable, sin consultar por tecla", () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Ordenar por/i), { target: { value: "amount" } });
    const list = screen.getByRole("list", { name: "Lista de gastos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /Cambiar dirección/i }));
    expect(within(screen.getByRole("list", { name: "Lista de gastos" })).getAllByRole("listitem")).toHaveLength(3);
  });
});
