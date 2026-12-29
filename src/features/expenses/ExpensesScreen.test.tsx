// @vitest-environment jsdom
// #255/#257 — the supplies form must never demand data it does not let Fer
// provide: simplified supplies need no units (#255), and reclassifying into a
// consumable supply must accept the units that create its stash (#257).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, within, cleanup } from "@testing-library/react";
import { ExpensesScreen } from "./ExpensesScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import { resetListRestoreForTests } from "../../lib/listRestore";
import type { LooseExpense, Purchase } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  saveExpense: vi.fn(),
  deleteExpense: vi.fn(),
}));
const receiptMocks = vi.hoisted(() => ({ upload: vi.fn(), open: vi.fn(), remove: vi.fn() }));
vi.mock("../../app/firebase/expenseReceipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/firebase/expenseReceipt")>()),
  uploadExpenseReceipt: receiptMocks.upload,
  openExpenseReceipt: receiptMocks.open,
  deleteExpenseReceipt: receiptMocks.remove,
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
      deleteExpense: mocks.deleteExpense,
    }),
  };
});

// #980: the screen opens on the CURRENT CDMX month, so fixtures seed
// month-relative dates — the #868 fixture's own pattern, hoisted for all.
const NOW_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
const day = (dd: string) => `${NOW_MONTH}-${dd}`;

function expense(partial: Partial<LooseExpense>): LooseExpense {
  return {
    id: "exp_1",
    storeId: "store_olivia",
    amount: 41.38,
    date: day("06"),
    category: "operation",
    createdAt: "2026-11-06T12:00:00.000Z",
    updatedAt: "2026-11-06T12:00:00.000Z",
    ...partial,
  };
}

beforeEach(() => {
  resetListRestoreForTests(); // #980: la caché de lista es de sesión; cada prueba parte de defaults
  localStorage.clear();
  mocks.state = fixtureState();
  mocks.saveExpense.mockReset();
  mocks.saveExpense.mockResolvedValue(undefined);
  mocks.deleteExpense.mockReset();
  mocks.deleteExpense.mockResolvedValue(undefined);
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
    expect(saved.date).toBe(day("06"));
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
      { id: "buy-cls", storeId: mocks.state!.activeStoreId!, supplierName: "S", items: [], status: "received", totalConfirmed: 10, paymentMethod: "cash", date: day("10"), createdAt: "", updatedAt: "" } as never];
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
    mocks.state!.expenses = [{ id: "exp-cls", storeId: mocks.state!.activeStoreId!, amount: 15, date: day("06"), category: "operation", createdAt: "", updatedAt: "" } as never];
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
    mocks.state!.expenses = [expense({ id: "exp-655", amount: 50, date: day("02"), description: "Gasolina" })];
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
    mocks.state!.expenses = [expense({ id: "exp-ok", amount: 20, date: day("03"), paymentMethod: "credit_card" })];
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
    // Filtered sum next to the unfiltered total — never confused. The
    // #980 period scope stays explicit in the same line.
    expect(screen.getByText(/1 de 3 gastos de/).textContent).toContain("$120.50 · $500.50 en todos los registros");
    // #868 QA: the folio searchable here is the one the close shows (#EXP_DE).
    fireEvent.change(screen.getByLabelText(/Buscar gastos/i), { target: { value: "EXP_DE" } });
    expect(screen.getByText(/Bolsas de empaque/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    expect(screen.getByText(/3 gastos sueltos/)).toBeTruthy();
  });

  it("#980 r2: dos gastos con prefijo de folio colisionado se buscan por su folio extendido — sin ambigüedad", () => {
    const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
    mocks.state!.expenses = [
      expense({ id: "exp_e7b7897b", amount: 147.90, description: "Copas de vino rosas", category: "supplies", paymentMethod: "credit_card", date: `${now}-07` }),
      expense({ id: "exp_e7c0d3bf", amount: 32, description: "Tarjetas para botella", category: "supplies", paymentMethod: "cash", date: `${now}-08` }),
    ];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.getByText(/2 gastos sueltos/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Buscar gastos/i), { target: { value: "EXP_E7B7" } });
    expect(screen.getByText(/1 de 2 gastos/)).toBeTruthy();
    expect(screen.getByText(/Copas de vino rosas/)).toBeTruthy();
    expect(screen.queryByText(/Tarjetas para botella/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Buscar gastos/i), { target: { value: "EXP_E7C0" } });
    expect(screen.getByText(/1 de 2 gastos/)).toBeTruthy();
    expect(screen.getByText(/Tarjetas para botella/)).toBeTruthy();
    expect(screen.queryByText(/Copas de vino rosas/)).toBeNull();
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

// ── #980 — el periodo de trabajo: el mes actual propone la vista inicial
// (diciembre al trabajar el cierre), «Todos los registros» conserva el
// histórico, «Sin fecha válida» nunca esconde registros, y el corte hereda
// mes y registro exacto vía ?mes= y ?gasto=.

describe("#980 — periodo de trabajo en Gastos", () => {
  const QUERY_CLEANUP = () => window.history.replaceState(null, "", "/productos/gastos");

  afterEach(QUERY_CLEANUP);

  function seedMonths() {
    const pastMonth = "2026-11";
    mocks.state!.expenses = [
      expense({ id: "exp_now1", amount: 100, description: "Cinta navideña", date: day("03") }),
      expense({ id: "exp_past", amount: 50, description: "Caja registradora", date: `${pastMonth}-15` }),
    ];
  }

  it("abre en el mes actual: los gastos del periodo visibles con su alcance explícito", () => {
    seedMonths();
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    const list = screen.getByRole("list", { name: "Lista de gastos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText(/Cinta navideña/)).toBeTruthy();
    const line = screen.getByText(/gastos? de/);
    expect(line.textContent).toContain("1 gasto de");
    expect(line.textContent).toContain("$100.00 · $150.00 en todos los registros");
  });

  it("«Todos los registros» consulta el histórico sin obligar a clasificar nada", () => {
    seedMonths();
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Periodo/i), { target: { value: "todos" } });
    const list = screen.getByRole("list", { name: "Lista de gastos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(/2 gastos · \$150\.00 en total/)).toBeTruthy();
  });

  it("un mes heredado sin gastos explica el alcance y ofrece el histórico — nunca un vacío mudo", () => {
    seedMonths();
    window.history.replaceState(null, "", "/productos/gastos?mes=2026-10");
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(screen.getByText(/Sin gastos en octubre 2026/)).toBeTruthy();
    expect(screen.getByText(/Consulta «Todos los registros» para revisar el histórico completo\./)).toBeTruthy();
    QUERY_CLEANUP();
  });

  it("?mes= hereda el periodo del corte aunque no sea el mes actual", () => {
    seedMonths();
    window.history.replaceState(null, "", "/productos/gastos?mes=2026-11");
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    const list = screen.getByRole("list", { name: "Lista de gastos" });
    expect(within(list).getByText(/Caja registradora/)).toBeTruthy();
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("?gasto= abre el registro exacto desde el desglose del cierre", async () => {
    seedMonths();
    window.history.replaceState(null, "", `/productos/gastos?mes=2026-11&gasto=exp_past`);
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    expect(await screen.findByText("Editar gasto")).toBeTruthy();
  });
});

// ── #655 entrega 2 — contrato restante: efecto resumido antes de guardar,
// sugerencia de duplicados, borrador recuperable, filtros de la cola y doble
// envío sin duplicar. Cifras esperadas calculadas a mano en centavos.

describe("#655 — efecto resumido antes de guardar", () => {
  it("muestra caja/adeudo según la forma de pago con el importe exacto", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "87.5" } });
    // 8750 cents → $87.50 sale de caja registrada con efectivo.
    fireEvent.change(screen.getByLabelText("Forma de pago"), { target: { value: "cash" } });
    const summary = screen.getByLabelText(/Efecto al guardar/i);
    expect(summary.textContent).toContain("$87.50");
    expect(summary.textContent).toContain("caja");
    // Con tarjeta el dinero NO sale de caja: aumenta el adeudo.
    fireEvent.change(screen.getByLabelText("Forma de pago"), { target: { value: "credit_card" } });
    expect(summary.textContent).toContain("adeudo de tarjeta");
    expect(summary.textContent).toContain("la caja no cambia");
  });

  it("simplificado anuncia gasto del periodo; insumos con unidades anuncian el almacén", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "1250" } });
    fireEvent.click(screen.getByLabelText(/Tratamiento simplificado/));
    expect(screen.getByLabelText(/Efecto al guardar/).textContent).toContain("Gasto del periodo");
    // Insumos: 41.38 = 4138¢ en 100 unidades → 41¢ con 38 unidades a 42¢.
    fireEvent.click(screen.getByLabelText(/Tratamiento simplificado/));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "41.38" } });
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "supplies" } });
    fireEvent.change(screen.getByLabelText(/Unidades compradas/), { target: { value: "100" } });
    const summary = screen.getByLabelText(/Efecto al guardar/);
    expect(summary.textContent).toContain("100 unidades");
    expect(summary.textContent).toContain("$0.41");
    expect(summary.textContent).toContain("$0.42");
  });
});

describe("#655 — sugerencia de posibles duplicados", () => {
  function seedDuplicable() {
    mocks.state!.expenses = [expense({ id: "exp-old", description: "Oxxo", amount: 87.5, date: day("10") })];
  }

  async function captureDuplicable() {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "87.50" } });
    fireEvent.change(screen.getByLabelText("Fecha del gasto (económica)"), { target: { value: day("11") } });
    fireEvent.change(screen.getByLabelText("Descripción (opcional)"), { target: { value: "oxxo" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
  }

  it("avisa con el candidato exacto y NO guarda hasta que la operadora confirme", async () => {
    seedDuplicable();
    await captureDuplicable();
    expect(await screen.findByText(/Posible duplicado/)).toBeTruthy();
    // The candidate names the stored record with its exact original figures.
    const dialog = screen.getByRole("dialog", { name: "¿Posible duplicado?" });
    expect(dialog.textContent).toContain("Oxxo");
    expect(dialog.textContent).toContain("$87.50");
    expect(mocks.saveExpense).not.toHaveBeenCalled();
  });

  it("«Guardar como nuevo» respeta la confirmación y no pierde los datos capturados", async () => {
    seedDuplicable();
    await captureDuplicable();
    fireEvent.click(await screen.findByRole("button", { name: /Guardar como nuevo/ }));
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    expect(mocks.saveExpense).toHaveBeenCalledTimes(1);
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.amount).toBe(87.5);
    expect(saved.description).toBe("oxxo");
    expect(saved.date).toBe(day("11"));
  });

  it("«Revisar» vuelve a la captura intacta (dos tickets parecidos pueden ser legítimos)", async () => {
    seedDuplicable();
    await captureDuplicable();
    fireEvent.click(await screen.findByRole("button", { name: "Revisar captura" }));
    expect(screen.queryByText(/Posible duplicado/)).toBeNull();
    expect(mocks.saveExpense).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Importe") as HTMLInputElement).value).toBe("87.50");
    expect((screen.getByLabelText("Descripción (opcional)") as HTMLInputElement).value).toBe("oxxo");
    // Saving again still asks (the duplicate still exists) — never silently.
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText(/Posible duplicado/)).toBeTruthy();
  });

  it("una captura sin candidato parecido guarda directo, sin diálogo", async () => {
    seedDuplicable();
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Descripción (opcional)"), { target: { value: "cine" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    expect(screen.queryByText(/Posible duplicado/)).toBeNull();
  });
});

describe("#655 — borrador recuperable de la captura", () => {
  it("al volver a la captura, lo tecrado sobrevive con aviso y descarte explícito", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "125.5" } });
    fireEvent.change(screen.getByLabelText("Descripción (opcional)"), { target: { value: "gasolina" } });
    // Navegación: la captura se cierra sin guardar (el borrador queda).
    fireEvent.click(screen.getByRole("button", { name: "Cerrar" }));
    cleanup();

    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    expect(await screen.findByText(/Borrador recuperado/)).toBeTruthy();
    expect((screen.getByLabelText("Importe") as HTMLInputElement).value).toBe("125.5");
    expect((screen.getByLabelText("Descripción (opcional)") as HTMLInputElement).value).toBe("gasolina");
    fireEvent.click(screen.getByRole("button", { name: "Descartar borrador" }));
    expect((screen.getByLabelText("Importe") as HTMLInputElement).value).toBe("");
    expect(screen.queryByText(/Borrador recuperado/)).toBeNull();
  });

  it("guardar limpia el borrador: la siguiente captura empieza en blanco", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "125.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    expect(screen.queryByText(/Borrador recuperado/)).toBeNull();
    expect((screen.getByLabelText("Importe") as HTMLInputElement).value).toBe("");
  });

  it("editar un registro existente nunca restaura ni pisa el borrador de captura nueva", async () => {
    localStorage.setItem("store-os:draft:expense:store_olivia", JSON.stringify({
      amountText: "99", date: day("17"), description: "pendiente", category: "operation",
      quantityText: "", simplified: false, paymentMethod: "",
    }));
    mocks.state!.expenses = [expense({ id: "exp-edit", description: "Cinta", category: "operation" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    expect(screen.queryByText(/Borrador recuperado/)).toBeNull();
    expect((screen.getByLabelText("Importe") as HTMLInputElement).value).toBe("41.38");
  });
});

describe("#655 — filtros en la tarjeta de pendientes", () => {
  function seedQueue() {
    mocks.state!.expenses = [
      expense({ id: "exp-a", amount: 50, date: day("02"), description: "Gasolina" }),
      expense({ id: "exp-b", amount: 30, date: day("05"), description: "Estacionamiento" }),
    ];
    mocks.state!.purchases = [{
      id: "pur-1", storeId: "store_olivia", date: day("08"), lines: [], subtotal: 100, totalConfirmed: 100,
      name: "Compra centro", tickets: [{ id: "pt-1", totalConfirmed: 100 }],
      createdAt: "2026-12-08T12:00:00.000Z", updatedAt: "2026-12-08T12:00:00.000Z",
    } as Purchase];
  }

  it("filtra por tipo conservando el total pendiente completo (nunca se esconde)", () => {
    seedQueue();
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    // Full pending total in the header — a filter never hides it.
    const header = screen.getByText(/capturados sin forma de pago/);
    expect(header.textContent).toContain("3 registros");
    expect(header.textContent).toContain("$180.00");
    const queue = () => within(screen.getByRole("list", { name: "Lista de pendientes de forma de pago" }));
    expect(queue().getAllByRole("listitem")).toHaveLength(3);
    // 50 + 30 = 8000¢ exact in the filtered view; $180.00 stays in the header.
    fireEvent.click(screen.getByRole("button", { name: "Gastos sueltos (2)" }));
    expect(header.textContent).toContain("viendo 2 ($80.00)");
    expect(queue().getAllByRole("listitem")).toHaveLength(2);
    expect(queue().getByText("Gasolina")).toBeTruthy();
    expect(queue().queryByText("Compra centro")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tickets de compra (1)" }));
    expect(queue().getByText("Compra centro")).toBeTruthy();
    expect(queue().queryByText("Gasolina")).toBeNull();
    expect(queue().getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Todos (3)" }));
    expect(queue().getByText("Estacionamiento")).toBeTruthy();
    expect(header.textContent).not.toContain("viendo");
  });
});

describe("#655 — doble envío no duplica", () => {
  it("dos clics en el mismo tick registran UN solo gasto", async () => {
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openCreate();
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "20" } });
    const save = screen.getByRole("button", { name: "Guardar gasto" });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(await screen.findByText("Gasto registrado.")).toBeTruthy();
    expect(mocks.saveExpense).toHaveBeenCalledTimes(1);
  });
});

describe("#655 — comprobante privado adjunto al origen", () => {
  beforeEach(() => {
    receiptMocks.upload.mockReset();
    receiptMocks.open.mockReset();
    receiptMocks.remove.mockReset();
  });

  it("adjunta el comprobante al MISMO gasto sin crear un segundo registro", async () => {
    mocks.state!.expenses = [expense({ id: "exp-rec", description: "Gasolina", category: "operation" })];
    receiptMocks.upload.mockResolvedValue({ path: "expenses/store_olivia/exp-rec/1-recibo.pdf", name: "recibo.pdf" });
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    // FileButton keeps the hidden input internal to the design system.
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "recibo.pdf", { type: "application/pdf" })] },
    });
    expect(await screen.findByText("Comprobante adjuntado al gasto.")).toBeTruthy();
    expect(mocks.saveExpense).toHaveBeenCalledTimes(1);
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.id).toBe("exp-rec");
    expect(saved.receiptPath).toBe("expenses/store_olivia/exp-rec/1-recibo.pdf");
    expect(saved.receiptName).toBe("recibo.pdf");
    // Attaching evidence never rewrites figures (provider keeps them exact).
    expect(saved.amount).toBe(41.38);
    expect(saved.date).toBe(day("06"));
  });

  it("un gasto con comprobante muestra Ver/Quitar y quitar limpia el campo", async () => {
    mocks.state!.expenses = [expense({ id: "exp-rec2", receiptPath: "expenses/store_olivia/exp-rec2/0-foto.jpg", receiptName: "foto.jpg" })];
    receiptMocks.remove.mockResolvedValue(undefined);
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    expect(screen.getByText("foto.jpg")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Quitar comprobante" }));
    expect(await screen.findByText("Comprobante quitado.")).toBeTruthy();
    expect(receiptMocks.remove).toHaveBeenCalledWith("expenses/store_olivia/exp-rec2/0-foto.jpg");
    const saved = mocks.saveExpense.mock.calls[0][0] as LooseExpense;
    expect(saved.receiptPath).toBeUndefined();
    expect(saved.receiptName).toBeUndefined();
  });

  it("eliminar el gasto limpia su comprobante privado ANTES de borrar el registro", async () => {
    const order: string[] = [];
    receiptMocks.remove.mockImplementation(async () => { order.push("receipt"); });
    mocks.deleteExpense.mockImplementation(async () => { order.push("expense"); });
    mocks.state!.expenses = [expense({ id: "exp-rec3", receiptPath: "expenses/store_olivia/exp-rec3/0.pdf" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText("Gasto eliminado.")).toBeTruthy();
    expect(order).toEqual(["receipt", "expense"]);
  });

  it("un fallo al limpiar el comprobante aborta el borrado del gasto (nunca deja huérfano)", async () => {
    receiptMocks.remove.mockRejectedValue(new Error("storage/unauthorized"));
    mocks.state!.expenses = [expense({ id: "exp-rec4", receiptPath: "expenses/store_olivia/exp-rec4/0.pdf" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText(/No se pudo quitar el comprobante privado/)).toBeTruthy();
    expect(mocks.deleteExpense).not.toHaveBeenCalled();
  });

  it("qa-20261218-01 B1: el REINTENTO de «Eliminar gasto» tras un comprobante colgante procede (sin aborto permanente)", async () => {
    const order: string[] = [];
    // First attempt: the receipt object is already gone (legacy dangling ref
    // the helper now tolerates would resolve; here it fails transiently).
    receiptMocks.remove.mockRejectedValueOnce(new Error("storage/object-not-found"));
    receiptMocks.remove.mockImplementationOnce(async () => { order.push("receipt"); });
    mocks.deleteExpense.mockImplementation(async () => { order.push("expense"); });
    mocks.state!.expenses = [expense({ id: "exp-rec5", receiptPath: "expenses/store_olivia/exp-rec5/0.pdf" })];
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText(/No se pudo quitar el comprobante privado/)).toBeTruthy();
    expect(mocks.deleteExpense).not.toHaveBeenCalled();
    // The retry — the exact remediation the return demands to exist — succeeds.
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText("Gasto eliminado.")).toBeTruthy();
    expect(order).toEqual(["receipt", "expense"]);
  });

  it("qa-20261218-01 M1: si el guardado falla tras subir, limpia el objeto recién subido (sin huérfano)", async () => {
    mocks.state!.expenses = [expense({ id: "exp-rec6", description: "Gasolina" })];
    receiptMocks.upload.mockResolvedValue({ path: "expenses/store_olivia/exp-rec6/1-recibo.pdf", name: "recibo.pdf" });
    mocks.saveExpense.mockRejectedValue(new Error("nube no disponible"));
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "recibo.pdf", { type: "application/pdf" })] },
    });
    expect(await screen.findByText("nube no disponible")).toBeTruthy();
    expect(receiptMocks.remove).toHaveBeenCalledWith("expenses/store_olivia/exp-rec6/1-recibo.pdf");
  });

  it("qa-20261218-01 M2: revoca el object URL del comprobante anterior al abrir otro", async () => {
    mocks.state!.expenses = [expense({ id: "exp-rec7", receiptPath: "expenses/store_olivia/exp-rec7/0.pdf" })];
    receiptMocks.open.mockResolvedValueOnce("blob:primero").mockResolvedValueOnce("blob:segundo");
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    render(<ToastProvider><ExpensesScreen /></ToastProvider>);
    await openEdit(0);
    fireEvent.click(screen.getByRole("button", { name: "Ver comprobante" }));
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith("blob:primero", "_blank"));
    fireEvent.click(screen.getByRole("button", { name: "Ver comprobante" }));
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith("blob:segundo", "_blank"));
    expect(revokeSpy).toHaveBeenCalledWith("blob:primero");
    openSpy.mockRestore();
    revokeSpy.mockRestore();
  });
});
