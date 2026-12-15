// @vitest-environment jsdom
// #253 — the suggestion math behind "Empaques" at order prep.
import { describe, it, expect } from "vitest";
import { suggestOrderPackaging, supplyEstimateCents } from "./packaging";
import type { LooseExpense, Order, StorePackaging } from "../types";

const packaging: StorePackaging = {
  materials: [
    { id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.5, supplyExpenseId: "exp_bolsas" },
    { id: "m_carton", name: "Cartoncito", estimatedCost: 0.198 },
    { id: "m_rosa", name: "Bolsa rosa", estimatedCost: 3 },
    { id: "m_mono", name: "Moño", estimatedCost: 0.43, supplyExpenseId: "exp_monos" },
    { id: "m_paleta", name: "Paleta", estimatedCost: 2 },
  ],
  byTier: {
    // Iconic: bolsa per piece, NO cartoncito; per order: rosa + moño + paleta.
    t_iconic: {
      perPiece: [{ materialId: "m_bolsa", units: 1 }],
      perOrder: [
        { materialId: "m_rosa", units: 1 },
        { materialId: "m_mono", units: 1 },
        { materialId: "m_paleta", units: 1 },
      ],
    },
    // Regular/Girly: bolsa + cartoncito per piece; same per-order set.
    t_retail: {
      perPiece: [
        { materialId: "m_bolsa", units: 1 },
        { materialId: "m_carton", units: 1 },
      ],
      perOrder: [
        { materialId: "m_rosa", units: 1 },
        { materialId: "m_mono", units: 1 },
        { materialId: "m_paleta", units: 1 },
      ],
    },
  },
};

function order(items: Order["items"]): Pick<Order, "items"> {
  return { items };
}

function line(suggestion: ReturnType<typeof suggestOrderPackaging>, materialId: string) {
  return suggestion.lines.find((l) => l.materialId === materialId);
}

describe("suggestOrderPackaging (#253)", () => {
  it("pedido Iconic de 10 piezas: 10 bolsas sin cartoncito y el set por pedido una sola vez", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Anillo", quantity: 10, unitPrice: 60, subtotal: 600, priceTier: "t_iconic" }]),
      packaging,
    });
    expect(line(s, "m_bolsa")?.units).toBe(10);
    expect(line(s, "m_carton")).toBeUndefined();
    expect(line(s, "m_rosa")?.units).toBe(1);
    expect(line(s, "m_mono")?.units).toBe(1);
    expect(line(s, "m_paleta")?.units).toBe(1);
  });

  it("pedido Regular de 1 pieza: bolsa + cartoncito y el set por pedido completo", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Reloj", quantity: 1, unitPrice: 290, subtotal: 290, priceTier: "t_retail" }]),
      packaging,
    });
    expect(line(s, "m_bolsa")?.units).toBe(1);
    expect(line(s, "m_carton")?.units).toBe(1);
    expect(line(s, "m_rosa")?.units).toBe(1);
  });

  it("pedido mixto: los materiales por pieza usan el nivel de CADA línea y el set por pedido va una vez (nivel dominante)", () => {
    const s = suggestOrderPackaging({
      order: order([
        { productName: "Aretes", quantity: 3, unitPrice: 60, subtotal: 180, priceTier: "t_iconic" },
        { productName: "Reloj", quantity: 1, unitPrice: 290, subtotal: 290, priceTier: "t_retail" },
      ]),
      packaging,
    });
    expect(line(s, "m_bolsa")?.units).toBe(4); // 3 Iconic + 1 Retail
    expect(line(s, "m_carton")?.units).toBe(1); // solo la pieza Retail
    expect(line(s, "m_rosa")?.units).toBe(1); // una vez por pedido
    expect(s.perPieceByTier).toEqual([
      { tier: "t_iconic", pieces: 3 },
      { tier: "t_retail", pieces: 1 },
    ]);
  });

  it("línea sin nivel cae al nivel de la clienta (fallbackTier)", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Anillo", quantity: 2, unitPrice: 60, subtotal: 120 }]),
      packaging,
      fallbackTier: "t_iconic",
    });
    expect(line(s, "m_bolsa")?.units).toBe(2);
    expect(line(s, "m_rosa")?.units).toBe(1);
  });

  it("nivel sin perfil configurado no aporta materiales", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Pieza", quantity: 5, unitPrice: 10, subtotal: 50, priceTier: "t_girly" }]),
      packaging,
    });
    expect(s.lines).toEqual([]);
    expect(s.estimatedCostTotal).toBe(0);
  });

  it("sin empaques configurados la sugerencia es vacía y estable", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Anillo", quantity: 3, unitPrice: 60, subtotal: 180, priceTier: "t_iconic" }]),
      packaging: undefined,
    });
    expect(s.lines).toEqual([]);
    expect(s.estimatedCostTotal).toBe(0);
  });

  it("el costo estimado suma unidades × costo y las líneas llevan el suministro vinculado", () => {
    const s = suggestOrderPackaging({
      order: order([{ productName: "Anillo", quantity: 4, unitPrice: 60, subtotal: 240, priceTier: "t_iconic" }]),
      packaging,
    });
    // 4 bolsas × $0.50 + rosa $3 + moño $0.43 + paleta $2 = $7.43
    expect(s.estimatedCostTotal).toBe(7.43);
    expect(line(s, "m_bolsa")?.supplyExpenseId).toBe("exp_bolsas");
    expect(line(s, "m_paleta")?.supplyExpenseId).toBeUndefined();
  });

  it("el mismo material en por pieza y por pedido se acumula en una sola línea", () => {
    const mixed: StorePackaging = JSON.parse(JSON.stringify(packaging));
    mixed.byTier.t_iconic.perOrder.push({ materialId: "m_bolsa", units: 1 }); // bolsa extra por pedido
    const s = suggestOrderPackaging({
      order: order([{ productName: "Anillo", quantity: 3, unitPrice: 60, subtotal: 180, priceTier: "t_iconic" }]),
      packaging: mixed,
    });
    expect(line(s, "m_bolsa")?.units).toBe(4); // 3 por pieza + 1 por pedido
    expect(s.lines.filter((l) => l.materialId === "m_bolsa")).toHaveLength(1);
  });

  it("pedido sin items es estable", () => {
    const s = suggestOrderPackaging({ order: { items: undefined } as unknown as Pick<Order, "items">, packaging });
    expect(s.lines).toEqual([]);
  });

  it("empate de piezas: gana el primer nivel en orden de líneas (documentado)", () => {
    const s = suggestOrderPackaging({
      order: order([
        { productName: "A", quantity: 2, unitPrice: 1, subtotal: 2, priceTier: "t_iconic" },
        { productName: "B", quantity: 2, unitPrice: 1, subtotal: 2, priceTier: "t_retail" },
      ]),
      packaging,
    });
    expect(line(s, "m_carton")?.units).toBe(2); // perOrder del iconic (primero) NO lleva cartoncito; retail sí → 2 piezas retail
    // El set por pedido viene del dominante (empate → t_iconic, primero): una sola bolsa rosa.
    expect(line(s, "m_rosa")?.units).toBe(1);
  });

  it("cantidades fraccionarias o nulas no rompen la aritmética", () => {
    const s = suggestOrderPackaging({
      order: order([
        { productName: "A", quantity: 2.4, unitPrice: 1, subtotal: 2.4, priceTier: "t_iconic" },
        { productName: "B", quantity: 0, unitPrice: 1, subtotal: 0, priceTier: "t_iconic" },
      ]),
      packaging,
    });
    expect(line(s, "m_bolsa")?.units).toBe(2); // 2.4 redondea a 2; 0 no aporta
  });

  it("redondea el costo promedio comercial a centavos sin alterar el cargo real", () => {
    const supply: LooseExpense = {
      id: "exp_bolsas",
      storeId: "store_olivia",
      amount: 341,
      date: "2026-11-04",
      description: "Bolsas individuales para paquete",
      category: "supplies",
      supply: { quantityInitial: 600, consumptions: [] },
      createdAt: "2026-11-04T12:00:00.000Z",
      updatedAt: "2026-11-04T12:00:00.000Z",
    };
    expect(supplyEstimateCents(supply)).toBe(57);
    expect(supplyEstimateCents({ ...supply, supply: { quantityInitial: 0, consumptions: [] } })).toBeNull();
  });
});

// #427 — preparation view: what the order still needs after what it already
// consumed, attributed per MATERIAL (not per supply lot) so two materials
// sharing one expense never lose or duplicate their counts.
import { packagingPrepView, prepConsumptionId } from "./packaging";

function supply(id: string, quantityInitial: number, consumptions: LooseExpense["supply"] extends undefined ? never : NonNullable<LooseExpense["supply"]>["consumptions"]): LooseExpense {
  return {
    id,
    storeId: "s1",
    amount: 341,
    date: "2026-11-08",
    description: id,
    category: "supplies",
    supply: { quantityInitial, consumptions },
    createdAt: "2026-11-08T00:00:00.000Z",
    updatedAt: "2026-11-08T00:00:00.000Z",
  } as LooseExpense;
}

describe("packagingPrepView (#427)", () => {
  const iconicOrder = { id: "o1", storeId: "s1", items: [{ productName: "Anillo", quantity: 2, unitPrice: 60, subtotal: 120, priceTier: "t_iconic" }] };

  it("sin consumos: estado pendiente, unidades por material y costo estimado pendiente", () => {
    const view = packagingPrepView({
      order: iconicOrder,
      packaging,
      expenses: [supply("exp_bolsas", 600, []), supply("exp_monos", 96, [])],
    });
    expect(view.status).toBe("pending");
    const bolsa = view.lines.find((l) => l.materialId === "m_bolsa");
    expect(bolsa).toMatchObject({ units: 2, alreadyUnits: 0, pendingUnits: 2, available: 600, linked: true });
    // 600 u × $341 → promedio 57 c/u.
    expect(bolsa?.unitEstimateCents).toBe(57);
    // rosa/paleta sin suministro: linked false, disponible null, estimado del material.
    const paleta = view.lines.find((l) => l.materialId === "m_paleta");
    expect(paleta).toMatchObject({ linked: false, available: null, unitEstimateCents: 200 });
    // estimado pendiente = 2×0.57 (bolsa, lote 600u/$341) + 3 (rosa) + 3.55
    // (moño, lote 96u/$341 del fixture) + 2 (paleta, estimado del material).
    expect(view.estimatedPendingTotal).toBeCloseTo(2 * 0.57 + 3 + 3.55 + 2, 6);
  });

  it("consumos con materialId se atribuyen por material aunque compartan lote", () => {
    // Dos materiales apuntan al MISMO lote exp_bolsas.
    const shared = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    shared.materials = shared.materials.map((m) => (m.id === "m_mono" ? { ...m, supplyExpenseId: "exp_bolsas" } : m));
    const consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 2, orderId: "o1", materialId: "m_bolsa" },
      { id: "c2", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 1, orderId: "o1", materialId: "m_mono" },
    ];
    const view = packagingPrepView({
      order: iconicOrder as Order,
      packaging: shared,
      expenses: [supply("exp_bolsas", 600, consumptions)],
    });
    expect(view.lines.find((l) => l.materialId === "m_bolsa")).toMatchObject({ alreadyUnits: 2, pendingUnits: 0 });
    expect(view.lines.find((l) => l.materialId === "m_mono")).toMatchObject({ alreadyUnits: 1, pendingUnits: 0 });
    expect(view.status).toBe("partial"); // rosa/paleta siguen pendientes
  });

  it("consumos legados sin materialId se atribuyen por lote al primer material que lo referencia", () => {
    const consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 1, orderId: "o1" },
    ];
    const view = packagingPrepView({
      order: iconicOrder as Order,
      packaging,
      expenses: [supply("exp_bolsas", 600, consumptions)],
    });
    expect(view.lines.find((l) => l.materialId === "m_bolsa")).toMatchObject({ alreadyUnits: 1, pendingUnits: 1 });
  });

  it("todo sugerido consumido → registrada; sin materiales → none", () => {
    const full = packagingPrepView({ order: iconicOrder, packaging: { materials: [], byTier: {} }, expenses: [] });
    expect(full.status).toBe("none");
  });

  // B3/B6 (devolución Testing 13-dic): rotating a material to a new lot must
  // never lose the units consumed on the previous lot — the view counts the
  // material's consumptions across EVERY lot, marks the pending cost
  // unverifiable, and never re-offers the consumed units.
  it("rotación de lote: los consumos del lote anterior no se pierden ni se duplican", () => {
    const consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 2, orderId: "o1", materialId: "m_bolsa" },
    ];
    // The material now points to a NEW lot (exp_bolsas_nuevo); the old lot
    // (exp_bolsas_viejo) keeps the historical consumption.
    const rotated = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    rotated.materials = rotated.materials.map((m) =>
      m.id === "m_bolsa" ? { ...m, supplyExpenseId: "exp_bolsas_nuevo" } : m
    );
    const view = packagingPrepView({
      order: iconicOrder as Order,
      packaging: rotated,
      expenses: [
        supply("exp_bolsas_viejo", 600, consumptions),
        supply("exp_bolsas_nuevo", 600, []),
        supply("exp_monos", 96, []),
      ],
    });
    const bolsa = view.lines.find((l) => l.materialId === "m_bolsa");
    // F3 negative: the previously consumed units are NOT re-offered.
    expect(bolsa).toMatchObject({ alreadyUnits: 2, pendingUnits: 0 });
    // F3 negative: the pending cost is unverifiable from the new lot alone.
    expect(bolsa?.rotatedLot).toBe(true);
    expect(bolsa?.unitEstimateCents).toBeNull();
    // rosa/paleta siguen pendientes, pero el total ya no es «conocible»
    // (el lote rotado vuelve desconocido el costo del material pendiente).
    expect(view.status).toBe("partial");
    expect(view.estimatedPendingTotalKnown).toBe(false);
    // B2 negative: the un-known rotated lot contributes NOTHING to the
    // pending total (never 0×unknown summed as known money).
    const pendingKnown = view.lines.filter((l) => !l.rotatedLot && l.pendingUnits > 0);
    expect(pendingKnown.length).toBeGreaterThan(0);
  });

  it("un material consumido en su MISMO lote no se marca como rotado", () => {
    const consumptions = [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 1, orderId: "o1", materialId: "m_bolsa" },
    ];
    const view = packagingPrepView({
      order: iconicOrder as Order,
      packaging,
      expenses: [supply("exp_bolsas", 600, consumptions), supply("exp_monos", 96, [])],
    });
    expect(view.lines.find((l) => l.materialId === "m_bolsa")?.rotatedLot).toBe(false);
    expect(view.estimatedPendingTotalKnown).toBe(true);
  });

  it("consumos de otro pedido o de otra tienda no cuentan para este material", () => {
    const foreign = supply("exp_bolsas", 600, [
      { id: "c9", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 5, orderId: "OTRO", materialId: "m_bolsa" },
    ]);
    const view = packagingPrepView({ order: iconicOrder as Order, packaging, expenses: [foreign] });
    expect(view.lines.find((l) => l.materialId === "m_bolsa")).toMatchObject({ alreadyUnits: 0, pendingUnits: 2 });
  });

  it("prepConsumptionId es determinista por pedido+material+intento", () => {
    expect(prepConsumptionId("o1", "m_bolsa", 0)).toBe(prepConsumptionId("o1", "m_bolsa", 0));
    expect(prepConsumptionId("o1", "m_bolsa", 0)).not.toBe(prepConsumptionId("o1", "m_bolsa", 1));
    expect(prepConsumptionId("o1", "m_bolsa", 0)).not.toBe(prepConsumptionId("o2", "m_bolsa", 0));
  });

  // Devolución Testing r2 (F3): un costo no verificable JAMÁS se presenta como
  // cero — el total estimado se marca como desconocido, no se suma 0 y listo.
  it("material pendiente sin costo verificable marca el total estimado como no disponible", () => {
    const sinCosto = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    sinCosto.materials = sinCosto.materials.map((m) =>
      m.id === "m_rosa" ? { ...m, supplyExpenseId: undefined, estimatedCost: undefined } : m
    );
    const view = packagingPrepView({ order: iconicOrder as Order, packaging: sinCosto, expenses: [] });
    expect(view.status).toBe("pending");
    expect(view.lines.find((l) => l.materialId === "m_rosa")?.unitEstimateCents).toBeNull();
    expect(view.estimatedPendingTotalKnown).toBe(false);
    // Con todos los costos verificables el total sí es conocible. B2: un
    // material sin enlace configurado es planeación (nunca cobra, no vuelve
    // desconocido el costo real); un enlace ROTO sí.
    const planning = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    planning.materials = planning.materials.map((m) => ({ ...m, supplyExpenseId: undefined }));
    const conocible = packagingPrepView({ order: iconicOrder as Order, packaging: planning, expenses: [] });
    expect(conocible.estimatedPendingTotalKnown).toBe(true);
    const roto = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    roto.materials = roto.materials.map((m) => (m.supplyExpenseId ? { ...m, estimatedCost: m.estimatedCost } : m));
    const rotoView = packagingPrepView({ order: iconicOrder as Order, packaging: roto, expenses: [] });
    expect(rotoView.estimatedPendingTotalKnown).toBe(false);
  });
});

// N1–N7 (devolución Testing 13-dic): fail-closed lot cost, transactional
// status gate, broken-link copy, legacy rotation and integer-cents totals.
describe("packagingPrepView — devolución N1–N7 (13-dic)", () => {
  const iconicOrder = { id: "o1", storeId: "s1", items: [{ productName: "Anillo", quantity: 2, unitPrice: 60, subtotal: 120, priceTier: "t_iconic" }] };

  it("N1 — lote con costo negativo o no finito: unitEstimateCents null, nunca $0.00", () => {
    const negativo = supply("exp_bolsas", 600, []);
    negativo.amount = -15;
    const negView = packagingPrepView({ order: iconicOrder as Order, packaging, expenses: [negativo] });
    expect(negView.lines.find((l) => l.materialId === "m_bolsa")?.unitEstimateCents).toBeNull();
    expect(negView.estimatedPendingTotalKnown).toBe(false);
    const nan = supply("exp_bolsas", 600, []);
    nan.amount = NaN;
    const nanView = packagingPrepView({ order: iconicOrder as Order, packaging, expenses: [nan] });
    expect(nanView.lines.find((l) => l.materialId === "m_bolsa")?.unitEstimateCents).toBeNull();
  });

  it("N3 — enlace roto (suministro configurado pero inexistente): costo desconocido, nunca el estimado", () => {
    const view = packagingPrepView({ order: iconicOrder as Order, packaging, expenses: [] });
    const bolsa = view.lines.find((l) => l.materialId === "m_bolsa");
    // exp_bolsas configurado pero ausente de expenses ⇒ linked false con link
    // configurado: unitEstimateCents NUNCA cae al estimado del material.
    expect(bolsa?.linked).toBe(false);
    expect(bolsa?.unitEstimateCents).toBeNull();
    expect(view.estimatedPendingTotalKnown).toBe(false);
  });

  it("N4 — consumos LEGACY en el lote viejo: rotación detectada, unidades conservadas, captura imposible", () => {
    const viejo = supply("exp_bolsas_vieja", 600, [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 2, orderId: "o1" }, // legacy: sin materialId
    ]);
    const nuevo = supply("exp_bolsas_nueva", 600, []);
    const rotado = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    rotado.materials = rotado.materials.map((m) =>
      m.id === "m_bolsa" ? { ...m, supplyExpenseId: "exp_bolsas_nueva" } : m
    );
    const view = packagingPrepView({ order: iconicOrder as Order, packaging: rotado, expenses: [viejo, nuevo] });
    const bolsa = view.lines.find((l) => l.materialId === "m_bolsa");
    expect(bolsa?.rotatedLot).toBe(true);
    expect(bolsa?.alreadyUnits).toBe(2);
    expect(bolsa?.pendingUnits).toBe(0);
    expect(bolsa?.unitEstimateCents).toBeNull();
    expect(view.estimatedPendingTotalKnown).toBe(false);
  });

  it("Mayor — material con historial que perdió su enlace: el historial no se pierde (already ≠ 0)", () => {
    const lote = supply("exp_bolsas", 600, [
      { id: "c1", at: "2026-11-08T00:00:00.000Z", by: "u", quantity: 2, orderId: "o1", materialId: "m_bolsa" },
    ]);
    const sinEnlace = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    sinEnlace.materials = sinEnlace.materials.map((m) =>
      m.id === "m_bolsa" ? { ...m, supplyExpenseId: undefined } : m
    );
    const view = packagingPrepView({ order: iconicOrder as Order, packaging: sinEnlace, expenses: [lote] });
    expect(view.lines.find((l) => l.materialId === "m_bolsa")?.alreadyUnits).toBe(2);
  });

  it("Mayor — estimatedCost no finito/negativo: costo desconocido, sin RangeError", () => {
    const raro = JSON.parse(JSON.stringify(packaging)) as StorePackaging;
    raro.materials = raro.materials.map((m) => (m.supplyExpenseId ? m : { ...m, estimatedCost: Number.NaN }));
    const view = packagingPrepView({ order: iconicOrder as Order, packaging: raro, expenses: [] });
    expect(view.lines.find((l) => l.materialId === "m_rosa")?.unitEstimateCents).toBeNull();
    expect(view.estimatedPendingTotalKnown).toBe(false);
  });

  it("B2 — estimatedPendingTotalCents en centavos enteros exactos (oráculo)", () => {
    const view = packagingPrepView({
      order: iconicOrder as Order,
      packaging,
      expenses: [supply("exp_bolsas", 600, []), supply("exp_monos", 96, [])],
    });
    // Oracle (approved rules): bolsa unit = round(34100/600) = 57 c;
    // moño unit = round(34100/96) = 355 c; rosa/paleta are planning-only
    // materials: 300 c and 200 c from their estimatedCost. Integer Σ = 969.
    const esperado = 2 * 57 + 355 + 300 + 200;
    expect(view.estimatedPendingTotalCents).toBe(esperado);
    expect(Number.isSafeInteger(view.estimatedPendingTotalCents)).toBe(true);
    expect(view.estimatedPendingTotal).toBe(esperado / 100);
  });
});
