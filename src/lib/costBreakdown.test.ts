import { describe, expect, it } from "vitest";
import {
  buildCostGroups,
  filterCostRows,
  foldAccents,
  resolveCostRows,
  type CostOrderMeta,
  type CostRowLike,
} from "./costBreakdown";

// #987 oracle: synthetic fixture mirroring every cost-row producer of
// monthlyClose.ts. Identity resolves from HISTORICAL order lines only —
// never from the current catalog, never from name coincidence across
// different product ids.

const P_LUNA = "prod-luna";
const P_LUNA_ALT = "prod-luna-alt";
const V_LUNA = "var-luna-1";
const P_SOL = "prod-sol";
const P_DIJE_A = "prod-dije-a";
const P_DIJE_B = "prod-dije-b";
const P_ANILLO = "prod-anillo";
const P_UNI = "prod-uni";

const orders: CostOrderMeta[] = [
  {
    id: "orderA0000001", folioLabel: "OLV-000001", partner: false, customerName: "Ana",
    items: [
      { productId: P_LUNA, variantId: V_LUNA, variantColor: "Oro", variantSize: "16 cm", productName: "Aretes Luna", quantity: 2, cost: 100 },
      { productId: P_LUNA_ALT, productName: "Aretes Luna", quantity: 1, cost: 150 },
    ],
  },
  {
    id: "orderB0000002", folioLabel: "OLV-000002", partner: true, customerName: "Bety",
    items: [{ productId: P_LUNA, variantId: V_LUNA, variantColor: "Oro", variantSize: "16 cm", productName: "Aretes Luna", quantity: 3, cost: 90 }],
  },
  {
    id: "orderC0000003", folioLabel: "OLV-000003", partner: false, customerName: "Caro",
    items: [{ productId: P_SOL, productName: "Pulsera Sol", quantity: 1, cost: 500 }],
  },
  {
    id: "orderD0000004", folioLabel: "OLV-000004", partner: false, customerName: "Dany",
    // Same name, DIFFERENT product ids, same line amount → ambiguous.
    items: [
      { productId: P_DIJE_A, productName: "Dije Cruz", quantity: 1, cost: 200 },
      { productId: P_DIJE_B, productName: "Dije Cruz", quantity: 1, cost: 200 },
    ],
  },
  {
    id: "orderE0000005", folioLabel: "OLV-000005", partner: false, customerName: "Eva",
    // Historical evidence lost: the row's product name matches no line.
    items: [{ productId: P_ANILLO, productName: "Anillo Perla", quantity: 1, cost: 80 }],
  },
  {
    id: "orderF0000006", folioLabel: "OLV-000006", partner: false, customerName: "Fer",
    // Same product, two variants, identical line amount → uniform (product
    // certain, variant/units not attributable).
    items: [
      { productId: P_UNI, variantId: "var-uni-1", variantColor: "Plata", productName: "Dibu Placa", quantity: 1, cost: 160 },
      { productId: P_UNI, variantId: "var-uni-2", variantColor: "Oro", productName: "Dibu Placa", quantity: 1, cost: 160 },
    ],
  },
];

const CUT = { pointId: "point1", corteId: "corteK1", date: "2026-12-05", label: "Mercado Jalisco" };

// Cost rows exactly as the close producers emit them (negative costs,
// positive post-sale reversal, signed sum == -costCents).
const rows: CostRowLike[] = [
  { date: "2026-12-03", reference: "A000001", orderId: "orderA0000001", customerName: "Ana", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -20000, evidence: "verified" },
  { date: "2026-12-03", reference: "A000001", orderId: "orderA0000001", customerName: "Ana", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -15000, evidence: "verified" },
  { date: "2026-12-10", reference: "A000001", orderId: "orderA0000001", concept: "Costo reversible de Aretes Luna (pieza devuelta)", productName: "Aretes Luna", amountCents: 10000, evidence: "verified" },
  { date: "2026-12-08", reference: "B000002", orderId: "orderB0000002", customerName: "Bety", concept: "Costo de Aretes Luna", productName: "Aretes Luna", amountCents: -27000, evidence: "verified" },
  { date: "2026-11-28", reference: "C000003", orderId: "orderC0000003", customerName: "Caro", concept: "Costo de Pulsera Sol", productName: "Pulsera Sol", amountCents: -50000, evidence: "verified" },
  { date: "2026-12-05", reference: "K1", concept: "Costo de venta en punto · Mercado Jalisco", amountCents: -12345, evidence: "verified", cut: CUT },
  { date: "2026-12-20", reference: "adj1", pointId: "point1", corteId: "corteK2", concept: "Ajuste de costo de punto", amountCents: -678, evidence: "verified" },
  { date: "2026-11", reference: "reg-1", concept: "Regularización histórica de costo", amountCents: -9999, evidence: "verified" },
  { date: "2026-12-15", reference: "D000004", orderId: "orderD0000004", customerName: "Dany", concept: "Costo de Dije Cruz", productName: "Dije Cruz", amountCents: -20000, evidence: "verified" },
  { date: "2026-12-16", reference: "E000005", orderId: "orderE0000005", customerName: "Eva", concept: "Costo de Collar Nube", productName: "Collar Nube", amountCents: -8000, evidence: "verified" },
  { date: "2026-12-18", reference: "F000006", orderId: "orderF0000006", customerName: "Fer", concept: "Costo de Dibu Placa", productName: "Dibu Placa", amountCents: -16000, evidence: "verified" },
];

const TOTAL = rows.reduce((sum, row) => sum + row.amountCents, 0);
const resolved = resolveCostRows(rows, orders);

describe("foldAccents", () => {
  it("pliega acentos, eñes y caja para búsqueda canónica", () => {
    expect(foldAccents("Aretes Ónix Ñandú")).toBe("aretes onix nandu");
    expect(foldAccents("DÍJE CRUZ")).toBe("dije cruz");
  });
});

describe("resolveCostRows", () => {
  it("resuelve identidad por nombre dentro del pedido y desambigua por importe exacto", () => {
    // -20000 (Ana) matches only order A's 2×$100 line, not the 1×$150 one.
    const luna2 = resolved.find(row => row.amountCents === -20000 && row.customerName === "Ana")!;
    expect(luna2.identity).toBe("resolved");
    expect(luna2.productId).toBe(P_LUNA);
    expect(luna2.variantId).toBe(V_LUNA);
    expect(luna2.units).toBe(2);
    expect(luna2.channel).toBe("directo");
    // -15000 lands on the name-twin line with a DIFFERENT stable id.
    const luna1 = resolved.find(row => row.amountCents === -15000)!;
    expect(luna1.identity).toBe("resolved");
    expect(luna1.productId).toBe(P_LUNA_ALT);
    expect(luna1.units).toBe(1);
  });

  it("agrupa partner por evidencia histórica, nunca por nombre actual", () => {
    const partnerRow = resolved.find(row => row.amountCents === -27000)!;
    expect(partnerRow.channel).toBe("partner");
  });

  it("marca ambigua cuando el nombre une productos distintos con el mismo importe", () => {
    const dije = resolved.find(row => row.amountCents === -20000 && row.productName === "Dije Cruz")!;
    expect(dije.identity).toBe("ambiguous");
    expect(dije.productId).toBeUndefined();
    expect(dije.units).toBeNull();
  });

  it("marca uniform cuando el producto es cierto pero la variante no es atribuible", () => {
    const dibu = resolved.find(row => row.amountCents === -16000)!;
    expect(dibu.identity).toBe("uniform");
    expect(dibu.productId).toBe(P_UNI);
    expect(dibu.variantId).toBeUndefined();
    expect(dibu.units).toBeNull();
  });

  it("usa el grupo de naturaleza cuando no hay identidad: sin línea, corte, ajuste y regularización", () => {
    const noLine = resolved.find(row => row.amountCents === -8000)!;
    expect(noLine.identity).toBe("byname");
    expect(noLine.channel).toBe("directo");
    const cut = resolved.find(row => row.amountCents === -12345)!;
    expect(cut.identity).toBe("nature");
    expect(cut.channel).toBe("puntos");
    const pointAdj = resolved.find(row => row.amountCents === -678)!;
    expect(pointAdj.identity).toBe("nature");
    expect(pointAdj.channel).toBe("puntos");
    const reg = resolved.find(row => row.amountCents === -9999)!;
    expect(reg.identity).toBe("nature");
    expect(reg.channel).toBe("indeterminado");
  });

  it("la reversión conserva identidad pero nunca unidades", () => {
    const reversal = resolved.find(row => row.amountCents === 10000)!;
    expect(reversal.identity).toBe("resolved");
    expect(reversal.productId).toBe(P_LUNA);
    expect(reversal.units).toBeNull();
  });

  it("un pedido ausente del mapa cae a identidad no disponible sin inventar", () => {
    const ghost = resolveCostRows(
      [{ date: "2026-12-01", reference: "ZZZ999", orderId: "orderGone", concept: "Costo de X", productName: "X", amountCents: -1000, evidence: "verified" }],
      orders,
    );
    expect(ghost[0].identity).toBe("byname");
    expect(ghost[0].channel).toBe("indeterminado");
  });
});

describe("buildCostGroups — reconciliación al centavo en los tres modos", () => {
  const modes = ["product", "order", "channel"] as const;
  for (const mode of modes) {
    it(`modo ${mode}: Σ grupos === Σ filas sin filtros`, () => {
      const groups = buildCostGroups(resolved, mode, "amount");
      expect(groups.reduce((sum, group) => sum + group.totalCents, 0)).toBe(TOTAL);
      expect(TOTAL).toBe(-169022);
    });
  }

  it("modo product: unidades, importe atribuible y promedio ponderado solo con filas acreditadas", () => {
    const groups = buildCostGroups(resolved, "product", "amount");
    const luna = groups.find(group => group.id === `${P_LUNA}|${V_LUNA}`)!;
    // -20000 (A) + -27000 (B) + +10000 (reversal stays in the TOTAL).
    expect(luna.totalCents).toBe(-37000);
    expect(luna.unitsTotal).toBe(5);
    // Attributable excludes the reversal; average rounds ONLY for display.
    expect(luna.attributableCents).toBe(47000);
    expect(luna.avgUnitCostCents).toBe(9400);
    const dibu = groups.find(group => group.id === `${P_UNI}|`)!;
    expect(dibu.totalCents).toBe(-16000);
    expect(dibu.unitsTotal).toBeNull();
    expect(dibu.avgUnitCostCents).toBeNull();
    const nature = groups.find(group => group.title === "Sin producto identificado")!;
    expect(nature.totalCents).toBe(-23022);
    const byname = groups.find(group => group.title === "Identidad no disponible")!;
    expect(byname.totalCents).toBe(-8000);
    const ambiguous = groups.find(group => group.title === "Identidad no determinable")!;
    expect(ambiguous.totalCents).toBe(-20000);
    // Same name, different stable ids → TWO separate groups, never merged.
    const lunaGroups = groups.filter(group => group.title === "Aretes Luna");
    expect(lunaGroups.length).toBe(2);
  });

  it("modo product: orden mayor costo primero con desempate estable", () => {
    const groups = buildCostGroups(resolved, "product", "amount");
    for (let index = 1; index < groups.length; index += 1) {
      const previous = groups[index - 1];
      const current = groups[index];
      expect(previous.totalCents).toBeLessThanOrEqual(current.totalCents);
      if (previous.totalCents === current.totalCents) expect(previous.title <= current.title).toBe(true);
    }
  });

  it("modo order: folio canónico, clienta y cortes agrupados por origen etiquetado", () => {
    const groups = buildCostGroups(resolved, "order", "amount");
    const orderA = groups.find(group => group.id === "order:orderA0000001")!;
    expect(orderA.title).toBe("OLV-000001");
    expect(orderA.subtitle).toContain("Ana");
    expect(orderA.totalCents).toBe(-25000); // -20000 -15000 +10000
    const cut = groups.find(group => group.id === "cut:corteK1")!;
    expect(cut.title).toContain("Mercado Jalisco");
    expect(cut.totalCents).toBe(-12345);
    const cutAdjustment = groups.find(group => group.id === "cut:corteK2")!;
    expect(cutAdjustment.totalCents).toBe(-678); // ajuste agrupado por su origen etiquetado
    const loose = groups.find(group => group.title === "Sin pedido identificado")!;
    expect(loose.totalCents).toBe(-9999); // solo la regularización, nunca un pedido inventado
  });

  it("modo channel: cuatro grupos por clasificación histórica acreditada", () => {
    const groups = buildCostGroups(resolved, "channel", "amount");
    const byTitle = new Map(groups.map(group => [group.title, group]));
    expect(byTitle.get("Pedidos directos")!.totalCents).toBe(-119000); // A -25000 + C -50000 + D/E/F -44000
    expect(byTitle.get("Partners")!.totalCents).toBe(-27000);
    expect(byTitle.get("Puntos de venta")!.totalCents).toBe(-13023);
    expect(byTitle.get("Canal no determinable")!.totalCents).toBe(-9999);
  });

  it("modo product: orden por unidades descendente pone grupos sin unidades al final", () => {
    const groups = buildCostGroups(resolved, "product", "units");
    const withUnits = groups.slice(0, 3);
    expect(withUnits.every(group => (group.unitsTotal ?? 0) > 0)).toBe(true);
    for (let index = 1; index < withUnits.length; index += 1) {
      expect(withUnits[index - 1].unitsTotal!).toBeGreaterThanOrEqual(withUnits[index].unitsTotal!);
    }
  });
});

describe("filterCostRows", () => {
  it("la búsqueda pliega acentos sobre producto, concepto, folio y clienta", () => {
    const hit = filterCostRows(resolved, { query: "pulsera" });
    expect(hit.length).toBe(1);
    const accented = filterCostRows(resolved, { query: "Púlséra" });
    expect(accented.length).toBe(1);
    expect(accented[0].productName).toBe("Pulsera Sol");
    const folio = filterCostRows(resolved, { query: "OLV-000003" });
    expect(folio.length).toBe(1);
    const client = filterCostRows(resolved, { query: "bety" });
    expect(client.length).toBe(1);
    expect(client[0].amountCents).toBe(-27000);
  });

  it("el filtro de canal combina con la búsqueda", () => {
    const partner = filterCostRows(resolved, { channel: "partner" });
    expect(partner.length).toBe(1);
    const both = filterCostRows(resolved, { query: "luna", channel: "partner" });
    expect(both.length).toBe(1);
    expect(both[0].amountCents).toBe(-27000);
    const all = filterCostRows(resolved, { channel: "all" });
    expect(all.length).toBe(resolved.length);
  });

  it("sin coincidencias devuelve vacío (estado explícito, nunca el total)", () => {
    expect(filterCostRows(resolved, { query: "zzz" })).toEqual([]);
  });
});
