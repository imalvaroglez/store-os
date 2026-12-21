// @vitest-environment jsdom
// #253 — the order-prep packaging sheet: suggestions from per-line levels,
// one-tap consumption of linked supplies with orderId, per-line problems
// (missing/unavailable supply) instead of blocking the order.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { PackagingSheet } from "./PackagingSheet";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import { orderReference } from "../../lib/orders";
import type { LooseExpense, Order } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  consumeSupply: vi.fn(),
}));

vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      activeStore: mocks.state?.stores.find((s) => s.id === mocks.state?.activeStoreId) ?? null,
      consumeSupply: mocks.consumeSupply,
    }),
  };
});

const packaging = {
  materials: [
    { id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.5, supplyExpenseId: "exp_bolsas" },
    { id: "m_rosa", name: "Bolsa rosa", estimatedCost: 3, supplyExpenseId: "exp_rosa" },
    { id: "m_mono", name: "Moño", estimatedCost: 0.43 },
  ],
  byTier: {
    t_iconic: {
      perPiece: [{ materialId: "m_bolsa", units: 1 }],
      perOrder: [
        { materialId: "m_rosa", units: 1 },
        { materialId: "m_mono", units: 1 },
      ],
    },
  },
};

function supplyExpense(id: string, quantityInitial: number, description: string): LooseExpense {
  return {
    id,
    storeId: "store_olivia",
    amount: 15,
    date: "2026-11-08",
    description,
    category: "supplies",
    supply: { quantityInitial, consumptions: [] },
    createdAt: "2026-11-08T00:00:00.000Z",
    updatedAt: "2026-11-08T00:00:00.000Z",
  };
}

function iconicOrder(quantity: number): Order {
  return {
    id: "order_pk",
    storeId: "store_olivia",
    customerId: "",
    items: [{ productName: "Anillo", quantity, unitPrice: 60, subtotal: 60 * quantity, priceTier: "t_iconic" }],
    deposit: 0,
    orderStatus: "preparing",
    paymentStatus: "unpaid",
    createdAt: "2026-11-08T00:00:00.000Z",
    updatedAt: "2026-11-08T00:00:00.000Z",
  } as Order;
}

let state: ReturnType<typeof fixtureState>;

beforeEach(() => {
  state = fixtureState();
  mocks.state = state;
  const store = { ...state.stores[0] };
  store.priceTiers = [{ id: "t_iconic", label: "Iconic", order: 1 }];
  store.defaultTierId = "t_iconic";
  store.packaging = JSON.parse(JSON.stringify(packaging));
  state.stores[0] = store;
  mocks.consumeSupply.mockReset();
  mocks.consumeSupply.mockResolvedValue(undefined);
});

describe("PackagingSheet (#253)", () => {
  it("identifica el pedido y a la clienta en el título", () => {
    const order = { ...iconicOrder(1), customerName: "Ana QA" };
    render(<ToastProvider><PackagingSheet order={order} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByRole("heading", { name: `Empaques del pedido #${orderReference(order.id)} · Ana QA` })).toBeTruthy();
  });

  it("muestra el promedio redondeado del suministro sin cambiar el consumo", () => {
    state.expenses.push({
      ...supplyExpense("exp_bolsas", 600, "Bolsas"),
      amount: 341,
    });
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/600 disponibles × \$0\.57/)).toBeTruthy();
  });

  it("sugiere por pieza + set por pedido y consume los suministros vinculados con orderId", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    state.stores[0].packaging!.materials = state.stores[0].packaging!.materials.map((m) =>
      m.id === "m_mono" ? { ...m, supplyExpenseId: "exp_mono" } : m
    );
    state.expenses.push(supplyExpense("exp_mono", 96, "Moñitos"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(4)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText("Bolsa transparente")).toBeTruthy();
    const bolsas = screen.getByDisplayValue("4");
    expect(bolsas).toBeTruthy();
    expect(screen.getAllByDisplayValue("1")).toHaveLength(2); // rosa ×1 y moño ×1
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/Consumo registrado/)).toBeTruthy();
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(3);
    const calls = mocks.consumeSupply.mock.calls;
    expect(calls[0][1]).toMatchObject({ quantity: 4, orderId: "order_pk" });
    expect(calls[1][1]).toMatchObject({ quantity: 1, orderId: "order_pk" });
    expect(calls[2][1]).toMatchObject({ quantity: 1, orderId: "order_pk" }); // moño
  });

  it("disponible insuficiente: ese material queda marcado y los demás sí se consumen", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 2, "Bolsas")); // sugerencia pide 4
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(4)} onClose={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/no se pudieron consumir/)).toBeTruthy();
    expect(screen.getByText("solo hay 2 disponibles")).toBeTruthy();
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(1); // solo la rosa
    expect(mocks.consumeSupply.mock.calls[0][1]).toMatchObject({ quantity: 1 });
  });

  it("material sin suministro vinculado: se lista como estimado y no se consume", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(2)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getAllByText(/solo planeación/).length).toBeGreaterThan(0); // hint del moño antes de consumir
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/no se pudieron consumir/)).toBeTruthy();
    // Bolsa y rosa se consumen; el moño (sin vincular) queda como problema listado.
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/sin suministro vinculado: este material es solo planeación/)).toBeTruthy();
  });

  it("reintentar tras falla parcial NO reconsume lo ya consumido (H1)", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(4)} onClose={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    // El moño (sin vincular) falla: bolsa y rosa se consumieron.
    expect(await screen.findByText(/no se pudieron consumir/)).toBeTruthy();
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(2);
    // Reintento: nada nuevo debe consumirse — solo se re-procesa el moño.
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    // El botón vuelve a su texto cuando run() terminó.
    await screen.findByText("Confirmar preparación");
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(2);
  });

  it("lo ya consumido en el pedido se descuenta de la sugerencia al abrir (F4)", () => {
    state.expenses.push({
      ...supplyExpense("exp_bolsas", 100, "Bolsas"),
      supply: {
        quantityInitial: 100,
        consumptions: [{ id: "c1", at: "2026-11-08T00:00:00.000Z", by: "uid_fer", quantity: 2, orderId: "order_pk" }],
      },
    });
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(4)} onClose={() => {}} /></ToastProvider>);
    // Sugerencia: 4 bolsas; ya se consumieron 2 en este pedido → default 2.
    expect(screen.getByDisplayValue("2")).toBeTruthy();
    expect(screen.getAllByText(/ya consumidos 2/).length).toBeGreaterThan(0);
    expect(screen.getByText(/98 disponibles/)).toBeTruthy();
  });

  it("material totalmente consumido en este pedido queda marcado y deshabilitado", () => {
    state.expenses.push({
      ...supplyExpense("exp_rosa", 10, "Bolsas rosa"),
      supply: {
        quantityInitial: 10,
        consumptions: [{ id: "c1", at: "2026-11-08T00:00:00.000Z", by: "uid_fer", quantity: 1, orderId: "order_pk" }],
      },
    });
    render(<ToastProvider><PackagingSheet order={iconicOrder(4)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText("Ya consumido en este pedido")).toBeTruthy();
    const rosa = screen.getByDisplayValue("0") as HTMLInputElement;
    expect(rosa.disabled).toBe(true);
  });

  it("sin empaques configurados: mensaje que guía a la configuración", () => {
    const state = mocks.state!;
    state.stores[0] = { ...state.stores[0], packaging: undefined };
    render(<ToastProvider><PackagingSheet order={iconicOrder(3)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Productos → Empaques/)).toBeTruthy();
  });
});

// #427 — one-confirmation preparation: a single button consumes; retries after
// an ambiguous/partial failure reuse the SAME deterministic consumption id (the
// transaction dedupes by id) and consumptions carry materialId.
describe("PackagingSheet preparación una-confirmación (#427)", () => {
  it("un solo botón confirma y consume con id determinista y materialId", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    state.stores[0].packaging!.materials = state.stores[0].packaging!.materials.map((m) =>
      m.id === "m_mono" ? { ...m, supplyExpenseId: "exp_mono" } : m
    );
    state.expenses.push(supplyExpense("exp_mono", 96, "Moñitos"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/Consumo registrado/)).toBeTruthy();
    const calls = mocks.consumeSupply.mock.calls;
    expect(calls[0][1]).toMatchObject({ quantity: 1, orderId: "order_pk", materialId: "m_bolsa" });
    expect(calls[0][1].id).toBe("prep-order_pk-m_bolsa-0");
    expect(calls[1][1].id).toBe("prep-order_pk-m_rosa-0");
    expect(calls[2][1].id).toBe("prep-order_pk-m_mono-0");
  });

  it("reintento tras fallo reutiliza el mismo id (deduplicable por transacción)", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/no se pudieron consumir/)).toBeTruthy(); // moño sin vincular
    const firstId = mocks.consumeSupply.mock.calls[0][1].id;
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    await screen.findByText("Confirmar preparación");
    // Bolsa NO se reconsume en este reintento (ya consumida en la sesión).
    expect(mocks.consumeSupply).toHaveBeenCalledTimes(2);
    expect(mocks.consumeSupply.mock.calls[0][1].id).toBe(firstId);
  });

  it("muestra el costo real estimado al confirmar con la advertencia de reparto de centavos", () => {
    state.expenses.push({ ...supplyExpense("exp_bolsas", 600, "Bolsas"), amount: 341 });
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Costo real al confirmar/i)).toBeTruthy();
    expect(screen.getByText(/puede variar un centavo/i)).toBeTruthy();
  });

  // QA14 bloqueante 2 — el estimado debe seguir las unidades EDITABLES, no la
  // sugerencia: con 1 centavo por unidad y 3 capturadas, ≈ $0.03.
  it("el estimado sigue las unidades capturadas, no la sugerencia", () => {
    state.expenses.push({ ...supplyExpense("exp_bolsas", 600, "Bolsas"), amount: 6 }); // $0.06/600 = 1¢ c/u
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    const units = screen.getAllByDisplayValue("1")[0] as HTMLInputElement; // bolsa perPiece (primera línea)
    fireEvent.change(units, { target: { value: "3" } });
    // B2 (devolución 13-dic): el moño SIN enlace es planeación — nunca cobra,
    // así que el costo real suma sólo lo vinculable: bolsa 3×$0.01 + rosa
    // $1.50 = $1.53 (antes sumaba el estimado del moño como cargo real).
    const estimate = screen.getByText((_, el) => el?.tagName === "P" && Boolean(el.textContent?.includes("Costo real al confirmar")));
    expect(estimate.textContent).toContain("$1.53");
  });

  // QA14 bloqueante 1 (F3) — reintento ambiguo con estado refrescado: la
  // primera unidad quedó comprometida en el suministro pero la respuesta se
  // perdió; tras el refresco, confirmar de nuevo NO debe volver a cargarla.
  it("reintento tras resultado ambiguo con estado refrescado NO cobra dos veces", async () => {
    const expense = supplyExpense("exp_bolsas", 100, "Bolsas");
    state.expenses.push(expense);
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    // La transacción comprometió la unidad y la respuesta se perdió.
    mocks.consumeSupply.mockImplementationOnce((_exp, payload) => {
      const committed = {
        ...expense,
        supply: {
          ...expense.supply!,
          consumptions: [
            ...expense.supply!.consumptions,
            { id: payload.id, at: "2026-12-12T00:00:00.000Z", by: "uid_fer", quantity: payload.quantity, orderId: payload.orderId, materialId: payload.materialId },
          ],
        },
      };
      mocks.state = { ...mocks.state!, expenses: mocks.state!.expenses.map((e) => (e.id === expense.id ? committed : e)) };
      return Promise.reject(new Error("timeout"));
    });
    const view = render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    expect(await screen.findByText(/no se pudieron consumir/)).toBeTruthy();
    // El store refresca el estado (moño sin vincular sigue como problema).
    view.rerender(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    const bolsasCalls = () => mocks.consumeSupply.mock.calls.filter((c) => c[1].materialId === "m_bolsa");
    expect(bolsasCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    await screen.findByText("Confirmar preparación");
    expect(bolsasCalls()).toHaveLength(1); // la bolsa comprometida NO se vuelve a cargar
  });

  // Devolución Testing r3 (F3) — bloqueo 2: una continuación parcial válida
  // (5 requeridas, 3 ya consumidas, 2 capturadas) debe consumir las 2,
  // no omitirlas con «Nada que consumir.».
  it("continuación parcial: consume lo pendiente capturado aunque ya existan consumos", async () => {
    const expense = {
      ...supplyExpense("exp_bolsas", 100, "Bolsas"),
      supply: {
        quantityInitial: 100,
        consumptions: [
          { id: "c_prev", at: "2026-12-11T00:00:00.000Z", by: "u", quantity: 3, orderId: "order_pk", materialId: "m_bolsa" },
        ],
      },
    };
    state.expenses.push(expense as LooseExpense);
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    state.stores[0].packaging!.materials = state.stores[0].packaging!.materials.map((m) =>
      m.id === "m_mono" ? { ...m, supplyExpenseId: "exp_mono" } : m
    );
    state.expenses.push(supplyExpense("exp_mono", 96, "Moñitos"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(5)} onClose={() => {}} /></ToastProvider>);
    // El formulario arranca con las 2 pendientes (5 − 3).
    expect(screen.getByDisplayValue("2")).toBeTruthy();
    expect(screen.getByText(/ya consumidos 3/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar preparación" }));
    await screen.findByText(/Consumo registrado/);
    const bolsas = mocks.consumeSupply.mock.calls.filter((c) => c[1].materialId === "m_bolsa");
    expect(bolsas).toHaveLength(1);
    expect(bolsas[0][1].quantity).toBe(2); // consume exactamente lo pendiente
    expect(screen.queryByText("Nada que consumir.")).toBeNull();
  });

  // Devolución Testing r3 (F3) — bloqueo 1: un costo no verificable nunca se
  // muestra como «≈ $0.00»; el estimado se declara No disponible.
  it("costo no verificable: el estimado dice No disponible, no ≈ $0.00", () => {
    // B2: el lote vinculado existe pero su cantidad inicial es ilegible —
    // costo desconocido, jamás el estimado del material ni $0.00.
    const loteIlegible = supplyExpense("exp_bolsas", 600, "Bolsas");
    (loteIlegible.supply as { quantityInitial: number }).quantityInitial = 0;
    state.expenses.push(loteIlegible);
    state.stores[0].packaging!.materials = [
      { id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.5, supplyExpenseId: "exp_bolsas" },
      { id: "m_caja", name: "Caja sin costo", estimatedCost: undefined, supplyExpenseId: undefined },
    ];
    state.stores[0].packaging!.byTier = {
      t_iconic: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [{ materialId: "m_caja", units: 1 }] },
    };
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    const estimate = screen.getByText((_, el) => el?.tagName === "P" && Boolean(el.textContent?.includes("Costo real al confirmar")));
    expect(estimate.textContent).toContain("No disponible");
    expect(estimate.textContent).not.toContain("$0.00");
  });

  // Devolución Testing r4 (F3/UX) — un material sin lote vinculado es solo
  // planeación: el texto previo a confirmar NO puede prometer que «el cargo
  // real saldrá del suministro» para él; debe declarar que no genera cargo.
  it("material sin suministro vinculado: el panel declara que no genera cargo al confirmar", () => {
    state.expenses.push(supplyExpense("exp_bolsas", 600, "Bolsas"));
    state.stores[0].packaging!.materials = [
      { id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.5, supplyExpenseId: "exp_bolsas" },
      { id: "m_caja", name: "Caja sin costo", estimatedCost: undefined, supplyExpenseId: undefined },
    ];
    state.stores[0].packaging!.byTier = {
      t_iconic: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [{ materialId: "m_caja", units: 1 }] },
    };
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    const estimate = screen.getByText((_, el) => el?.tagName === "P" && Boolean(el.textContent?.includes("Costo real al confirmar")));
    expect(estimate.textContent).not.toContain("el cargo real saldrá del suministro al confirmar");
    expect(estimate.textContent).toContain("no generan cargo al confirmar");
  });

  // Variante con estimado conocido pero un material capturado sin vínculo:
  // la aclaración de planeación debe aparecer también en la rama conocida.
  it("estimado conocido + material sin vínculo: también aclara que ese material no genera cargo", () => {
    state.expenses.push(supplyExpense("exp_bolsas", 100, "Bolsas"));
    state.expenses.push(supplyExpense("exp_rosa", 10, "Bolsas rosa"));
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>); // moño sin vincular
    const estimate = screen.getByText((_, el) => el?.tagName === "P" && Boolean(el.textContent?.includes("Costo real al confirmar")));
    expect(estimate.textContent).toContain("no generan cargo al confirmar");
  });
});

// #840 B1/B4/B5 (devolución Testing 13-dic): fail-closed del costo por lote
// inválido, hoja de consulta en cancelados y fecha civil CDMX del cargo.
describe("#840 — correcciones B1/B4/B5", () => {
  it("B1 — lote con cantidad inicial inválida muestra «costo por verificar», sin costo fabricado ni error de render", () => {
    const lote = supplyExpense("exp_bad", 0, "Lote inválido");
    lote.amount = NaN;
    state.expenses.push(lote);
    state.stores[0].packaging!.materials = [
      { id: "m_bolsa", name: "Bolsa", estimatedCost: 0.5, supplyExpenseId: "exp_bad" },
    ];
    state.stores[0].packaging!.byTier = {
      t_iconic: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [] },
    };
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/costo por verificar/)).toBeTruthy();
    expect(screen.queryByText(/\$NaN/)).toBeNull();
    const estimate = screen.getByText((_, el) => el?.tagName === "P" && Boolean(el.textContent?.includes("Costo real al confirmar")));
    expect(estimate.textContent).toContain("No disponible");
  });

  it("B4 — pedido cancelado: hoja de sólo consulta, sin captura ni botón de confirmar", () => {
    state.expenses.push(supplyExpense("exp_bolsas", 600, "Bolsas"));
    const cancelled = { ...iconicOrder(1), orderStatus: "cancelled" } as never;
    render(<ToastProvider><PackagingSheet order={cancelled} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Pedido cancelado\. La hoja es de consulta/)).toBeTruthy();
    expect(screen.queryByLabelText(/Unidades/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Confirmar preparación/i })).toBeNull();
  });

  it("B5 — el cargo registrado muestra su fecha civil CDMX, no el corte UTC", () => {
    const charged = {
      ...iconicOrder(1),
      saleExpenses: [{
        id: "sup_c1", at: "2026-11-20T02:30:00.000Z", by: "u1", amountCents: 150,
        description: "Bolsas", expenseId: "exp_bolsas", supplyConsumptionId: "c1",
      }],
    } as never;
    render(<ToastProvider><PackagingSheet order={charged} onClose={() => {}} /></ToastProvider>);
    // 02:30 UTC = 20:30 del 19-nov CDMX: la fecha civil es 2026-11-19.
    expect(screen.getByText(/2026-11-19/)).toBeTruthy();
    expect(screen.queryByText(/2026-11-20/)).toBeNull();
  });

  it("B4 — pedido «preguntó» (asked): run() rechaza antes de consumir cualquier suministro", async () => {
    state.expenses.push(supplyExpense("exp_bolsas", 600, "Bolsas"));
    const asked = { ...iconicOrder(1), orderStatus: "asked" } as never;
    render(<ToastProvider><PackagingSheet order={asked} onClose={() => {}} /></ToastProvider>);
    const button = screen.queryByRole("button", { name: /Confirmar preparación/i });
    if (button) fireEvent.click(button);
    // F3 negative: an unconfirmed order never consumes supplies — the guard
    // fires before any consumeSupply call, even from a stale view.
    await vi.waitFor(() => {
      expect(mocks.consumeSupply).not.toHaveBeenCalled();
    });
  });

  it("B3/B6 — lote rotado con consumo previo: no se capturan unidades nuevas y run() no consume el lote nuevo", async () => {
    // The OLD lot keeps the order's consumption; the material now points to a
    // NEW lot. The historical units must not vanish and the rotated material
    // must not offer a fresh capture on the new lot.
    const viejo = supplyExpense("exp_bolsas_vieja", 600, "Bolsas lote viejo");
    viejo.supply!.consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u1", quantity: 1, orderId: "order_pk", materialId: "m_bolsa" },
    ];
    state.expenses.push(viejo);
    state.expenses.push(supplyExpense("exp_bolsas_nueva", 600, "Bolsas lote nueva"));
    state.expenses.push(supplyExpense("exp_rosa", 50, "Bolsas rosa"));
    state.stores[0].packaging!.materials = state.stores[0].packaging!.materials.map((m) =>
      m.id === "m_bolsa" ? { ...m, supplyExpenseId: "exp_bolsas_nueva" } : m
    );
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    // The rotated material shows its historical consumption, never a capture.
    expect(screen.getByText(/ya consumidos 1/)).toBeTruthy();
    expect(screen.getByText(/lote cambiado con consumos previos/)).toBeTruthy();
    const inputs = screen.queryAllByLabelText(/Unidades/i);
    // rosa/mono remain capturable; the rotated bolsa must NOT offer a field.
    expect(inputs.length).toBeLessThan(3);
    const button = screen.queryByRole("button", { name: /Confirmar preparación/i });
    if (button) fireEvent.click(button);
    await vi.waitFor(() => {
      const calls = mocks.consumeSupply.mock.calls as unknown as [{ id: string }][];
      // F3 negative: the rotated lot is never charged from this sheet.
      expect(calls.every((call) => call[0].id !== "exp_bolsas_nueva")).toBe(true);
    });
  });
});

describe("#840 — devolución N1–N7 (13-dic)", () => {
  it("N1 — lote con costo negativo: botón de confirmación no habilita un cargo $0.00", () => {
    const lote = supplyExpense("exp_bad", 600, "Lote negativo");
    lote.amount = -15;
    state.expenses.push(lote);
    state.stores[0].packaging!.materials = [
      { id: "m_bolsa", name: "Bolsa", estimatedCost: 0.5, supplyExpenseId: "exp_bad" },
    ];
    state.stores[0].packaging!.byTier = { t_iconic: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [] } };
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getAllByText(/costo por verificar/).length).toBeGreaterThan(0);
    const button = screen.getByRole("button", { name: /Confirma solo materiales con costo verificable/ });
    // Fail-closed: unknown lot cost never enables the authorization.
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("N2 — #915 inc.1: pedido delivered con captura abierta para los empaques olvidados", () => {
    state.expenses.push(supplyExpense("exp_bolsas", 600, "Bolsas"));
    const delivered = { ...iconicOrder(1), orderStatus: "delivered" } as never;
    render(<ToastProvider><PackagingSheet order={delivered} onClose={() => {}} /></ToastProvider>);
    // La captura reabre: unidades visibles y el botón nombra el caso entregado.
    expect(screen.getAllByLabelText(/Unidades/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Registrar empaques/i })).toBeTruthy();
    expect(screen.getByText(/Pedido entregado: registra aquí los empaques que faltaron/)).toBeTruthy();
  });

  it("N2 — pedido quoted con registros: hoja de consulta, no promete una escritura", () => {
    state.expenses.push(supplyExpense("exp_bolsas", 600, "Bolsas"));
    const quoted = { ...iconicOrder(1), orderStatus: "quoted" } as never;
    render(<ToastProvider><PackagingSheet order={quoted} onClose={() => {}} /></ToastProvider>);
    expect(screen.queryByLabelText(/Unidades/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Confirmar preparación/i })).toBeNull();
  });

  it("N3 — enlace roto: dice «suministro no disponible — costo por verificar», nunca el estimado", () => {
    // supplyExpenseId configurado a un gasto que NO existe en state.
    state.stores[0].packaging!.materials = [
      { id: "m_bolsa", name: "Bolsa", estimatedCost: 0.5, supplyExpenseId: "exp_inexistente" },
    ];
    state.stores[0].packaging!.byTier = { t_iconic: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [] } };
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    expect(screen.getByText(/suministro no disponible — costo por verificar/)).toBeTruthy();
    expect(screen.queryByText(/estimado \$0\.50 c\/u/)).toBeNull();
  });

  it("N5 — delivered con consumo huérfano: filas visibles «por verificar», hoja no vacía ni corrupta", () => {
    const lote = supplyExpense("exp_bolsas", 600, "Bolsas");
    lote.supply!.consumptions = [
      { id: "c9", at: "2026-11-08T00:00:00.000Z", by: "u1", quantity: 1, orderId: "order_pk", materialId: "m_bolsa" },
    ];
    state.expenses.push(lote);
    const entregado = {
      ...iconicOrder(1),
      orderStatus: "delivered",
      // Cargo CORRUPTO: amountCents negativo — jamás −$1.00 ni $NaN.
      saleExpenses: [{ id: "sup_c9", at: "2026-11-08T02:30:00.000Z", by: "u1", amountCents: -100, description: "Bolsas", expenseId: "exp_bolsas", supplyConsumptionId: "c9" }],
    } as never;
    render(<ToastProvider><PackagingSheet order={entregado} onClose={() => {}} /></ToastProvider>);
    expect(screen.getAllByText(/costo por verificar/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/-\$1\.00/)).toBeNull();
    expect(screen.queryByText(/\$NaN/)).toBeNull();
    expect(screen.getAllByText(/Hay consumos cuyo cargo no se puede verificar/).length).toBeGreaterThan(0);
  });

  it("N5 — cargo con amountCents ilegible: «costo por verificar», sin $NaN", () => {
    const ilegible = {
      ...iconicOrder(1),
      saleExpenses: [{ id: "sup_cx", at: "2026-11-20T02:30:00.000Z", by: "u1", amountCents: Number.NaN, description: "Bolsas", expenseId: "exp_bolsas", supplyConsumptionId: "cx" }],
    } as never;
    render(<ToastProvider><PackagingSheet order={ilegible} onClose={() => {}} /></ToastProvider>);
    expect(screen.getAllByText(/costo por verificar/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$NaN/)).toBeNull();
  });

  it("N7 — lote rotado con unidades capturadas: sólo bloquea su línea; los demás materiales confirman", async () => {
    const viejo = supplyExpense("exp_bolsas_vieja", 600, "Lote viejo");
    viejo.supply!.consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u1", quantity: 1, orderId: "order_pk", materialId: "m_bolsa" },
    ];
    state.expenses.push(viejo);
    state.expenses.push(supplyExpense("exp_bolsas_nueva", 600, "Lote nueva"));
    state.expenses.push(supplyExpense("exp_rosa", 50, "Bolsas rosa"));
    state.stores[0].packaging!.materials = state.stores[0].packaging!.materials.map((m) =>
      m.id === "m_bolsa" ? { ...m, supplyExpenseId: "exp_bolsas_nueva" } : m
    );
    render(<ToastProvider><PackagingSheet order={iconicOrder(1)} onClose={() => {}} /></ToastProvider>);
    const button = screen.getByRole("button", { name: /Confirma solo materiales con costo verificable|Confirmar/i });
    fireEvent.click(button);
    await vi.waitFor(() => {
      const calls = mocks.consumeSupply.mock.calls as unknown as [{ id: string }][];
      // The rotated line blocks ONLY itself: rosa still consumes normally.
      const consumioRosa = calls.some(([call]) => call.id === "exp_rosa");
      expect(consumioRosa).toBe(true);
      expect(calls.every(([{ id }]) => id !== "exp_bolsas_nueva")).toBe(true);
    });
  });
});
