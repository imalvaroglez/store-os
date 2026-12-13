import { describe, expect, it } from "vitest";
import {
  bestTierForCart,
  calculateOrderPricing,
  cartSavings,
  suggestedPrice,
  tierQualifies,
  defaultTier,
  tiersForStore,
  CANONICAL_TIERS,
  REGULAR_TIER_ID,
  type CartQtyLine,
  orderTierRecommendation,
} from "./pricing";
import type { PriceTierDef } from "../types";
import { migrateCatalog } from "./catalog";
import { CURRENT_PRODUCT_SCHEMA_VERSION } from "../types";
import type { AppState, Store, Product, Order } from "../types";

describe("suggestedPrice", () => {
  it("applies markup over cost, rounded to whole MXN", () => {
    expect(suggestedPrice(500, { kind: "markup", percent: 120 })).toBe(1100);
    expect(suggestedPrice(99.6, { kind: "markup", percent: 50 })).toBe(149);
  });
  it("is undefined without cost or rule", () => {
    expect(suggestedPrice(undefined, { kind: "markup", percent: 100 })).toBeUndefined();
    expect(suggestedPrice(100, undefined)).toBeUndefined();
  });
});

describe("tiersForStore / defaultTier", () => {
  const store = {
    priceTiers: [
      { id: "t_b", label: "Mayoreo", order: 1 },
      { id: "t_a", label: "Menudeo", order: 0, hidden: true },
      { id: "t_c", label: "Emprendedora", order: 2 },
    ],
    defaultTierId: "t_b",
  } as unknown as Store;

  it("returns visible tiers ordered, hiding hidden ones", () => {
    expect(tiersForStore(store).map((t) => t.id)).toEqual(["t_b", "t_c"]);
  });
  it("falls back to the canonical 3 when the store has none", () => {
    expect(tiersForStore({}).map((t) => t.id)).toEqual(CANONICAL_TIERS.map((t) => t.id));
  });
  it("defaultTier never returns a hidden or missing tier", () => {
    expect(defaultTier(store)?.id).toBe("t_b");
    expect(defaultTier({ ...store, defaultTierId: "t_a" })?.id).toBe("t_b"); // hidden → fallback
    expect(defaultTier({ ...store, defaultTierId: "nope" })?.id).toBe("t_b"); // missing → fallback
  });
});

describe("migrateCatalog — scalable pricing (v2)", () => {
  function legacyState() {
    const store: Store = {
      id: "s1", name: "S", slug: "s", type: "inventory_tiered",
      createdAt: "", updatedAt: "",
    };
    const product = {
      id: "p1", storeId: "s1", name: "X", category: "jewelry" as const,
      isPublic: true,
      prices: { retail: 100, wholesale: 80 },
      createdAt: "", updatedAt: "",
    } as unknown as Product;
    const order = {
      id: "o1", storeId: "s1", customerId: "c1", productName: "X",
      quantity: 1, price: 100, deposit: 0, status: "asked" as const,
      priceTier: "wholesale", createdAt: "", updatedAt: "",
    } as unknown as Order;
    return { stores: [store], products: [product], orders: [order] } as unknown as AppState;
  }

  it("migrates store tiers, product price keys, and order tier ids", () => {
    const out = migrateCatalog(legacyState());
    expect(out.stores[0].priceTiers?.map((t) => t.id)).toEqual(["t_retail", "t_wholesale", "t_reseller"]);
    expect(out.stores[0].defaultTierId).toBe("t_retail");
    const p = out.products[0];
    expect(p.schemaVersion).toBe(CURRENT_PRODUCT_SCHEMA_VERSION);
    expect(p.prices).toEqual({ t_retail: 100, t_wholesale: 80 });
    expect(out.orders[0].items[0].priceTier).toBe("t_wholesale");
  });

  it("is idempotent and keeps references for unchanged docs", () => {
    const first = migrateCatalog(legacyState());
    const second = migrateCatalog(first);
    expect(second).toBe(first); // fully no-op returns the same state object
    expect(second.stores[0]).toBe(first.stores[0]);
    expect(second.products[0]).toBe(first.products[0]);
    expect(second.orders[0]).toBe(first.orders[0]);
  });
});

// --- Carrito público: calificación de tiers (semántica del owner, 2026-08-29).
// Números del owner: Regular $140 / Girly $120 (desde 5 piezas) / Iconic $90
// (desde $1,000 A PRECIO ICONIC — nunca a precio menudeo).
const cartTiers: PriceTierDef[] = [
  { id: "t_retail", label: "Regular", order: 0 },
  { id: "t_girly", label: "Girly", order: 1, minPieces: 5 },
  { id: "t_iconic", label: "Iconic", order: 2, minAmount: 1000 },
];
const tenPieces: CartQtyLine[] = [
  { qty: 10, unitPrices: { t_retail: 140, t_girly: 120, t_iconic: 90 } },
];

describe("tierQualifies — mínimos del carrito", () => {
  it("minPieces califica por el total de piezas del carrito", () => {
    const girly = cartTiers[1];
    expect(tierQualifies(girly, [{ qty: 4, unitPrices: {} }])).toBe(false);
    expect(tierQualifies(girly, [{ qty: 3, unitPrices: {} }, { qty: 2, unitPrices: {} }])).toBe(true);
  });

  it("minAmount se evalúa al precio DEL PROPIO tier, no al menudeo", () => {
    const iconic = cartTiers[2];
    // 11 × $140 (Regular) = $1,540 NO califican: a precio Iconic son $990.
    expect(tierQualifies(iconic, [{ qty: 11, unitPrices: tenPieces[0].unitPrices }])).toBe(false);
    // 12 × $90 = $1,080 sí.
    expect(tierQualifies(iconic, [{ qty: 12, unitPrices: tenPieces[0].unitPrices }])).toBe(true);
  });

  it("sin precio del tier en la línea no califica minAmount (conservador)", () => {
    const iconic = cartTiers[2];
    expect(tierQualifies(iconic, [{ qty: 100, unitPrices: { t_retail: 140 } }])).toBe(false);
  });

  it("un tier sin mínimos siempre califica", () => {
    expect(tierQualifies(cartTiers[0], [])).toBe(true);
  });
});

describe("bestTierForCart — el mejor tier visible que califica", () => {
  it("devuelve el primero por order que cumpla sus mínimos", () => {
    expect(bestTierForCart(cartTiers, tenPieces)?.id).toBe("t_girly");
    expect(bestTierForCart(cartTiers, [{ qty: 12, unitPrices: tenPieces[0].unitPrices }])?.id).toBe("t_iconic");
    expect(bestTierForCart(cartTiers, [{ qty: 2, unitPrices: tenPieces[0].unitPrices }])?.id).toBe("t_retail");
  });
});

describe("cartSavings — ahorro frente a menudeo", () => {
  it("Σ cantidad × (precio base − precio del tier)", () => {
    expect(cartSavings(cartTiers[1], "t_retail", tenPieces)).toBe(200); // 10 × (140 − 120)
  });
});

describe("calculateOrderPricing — resumen canónico del pedido", () => {
  it("resuelve Regular, Girly e Iconic con subtotales reales", () => {
    const one = calculateOrderPricing(cartTiers, [{ qty: 1, unitPrices: tenPieces[0].unitPrices }])!;
    expect(one.activeTier.tier.id).toBe("t_retail");
    expect(one.estimatedSubtotal).toBe(140);
    expect(one.lineBreakdown).toEqual([{ unitPrice: 140, subtotal: 140 }]);
    expect(one.tiers.find((entry) => entry.tier.id === "t_girly")?.piecesRemaining).toBe(4);
    expect(one.aspirationalTier.amountRemaining).toBe(910);

    const five = calculateOrderPricing(cartTiers, [{ qty: 5, unitPrices: tenPieces[0].unitPrices }])!;
    expect(five.activeTier.tier.id).toBe("t_girly");
    expect(five.estimatedSubtotal).toBe(600);
    expect(five.savingsVsBase).toBe(100);
    expect(five.lineBreakdown).toEqual([{ unitPrice: 120, subtotal: 600 }]);

    const eleven = calculateOrderPricing(cartTiers, [{ qty: 11, unitPrices: tenPieces[0].unitPrices }])!;
    expect(eleven.activeTier.tier.id).toBe("t_girly");
    expect(eleven.aspirationalTier.subtotal).toBe(990);
    expect(eleven.aspirationalTier.amountRemaining).toBe(10);

    const twelve = calculateOrderPricing(cartTiers, [{ qty: 12, unitPrices: tenPieces[0].unitPrices }])!;
    expect(twelve.activeTier.tier.id).toBe("t_iconic");
    expect(twelve.estimatedSubtotal).toBe(1080);
    expect(twelve.savingsVsBase).toBe(600);
    expect(twelve.lineBreakdown).toEqual([{ unitPrice: 90, subtotal: 1080 }]);
  });

  it("Iconic tiene prioridad aunque no se hayan desbloqueado 5 piezas", () => {
    const expensive = [{ qty: 2, unitPrices: { t_retail: 700, t_girly: 650, t_iconic: 600 } }];
    expect(calculateOrderPricing(cartTiers, expensive)?.activeTier.tier.id).toBe("t_iconic");
  });

  it("un precio faltante cae al más profundo disponible — el cálculo nunca desaparece", () => {
    const pricing = calculateOrderPricing(cartTiers, [
      { qty: 1, unitPrices: { t_retail: 140, t_girly: 120 } },
    ])!;
    expect(pricing).not.toBeNull();
    // Iconic se estima con el precio más profundo que la línea sí tiene.
    expect(pricing.aspirationalTier.tier.id).toBe("t_iconic");
    expect(pricing.aspirationalTier.subtotal).toBe(120);
    // Sin todos los precios propios del tier, la REGLA no califica (estricta).
    expect(pricing.aspirationalTier.qualifies).toBe(false);
    expect(pricing.activeTier.tier.id).toBe("t_retail");
    expect(pricing.estimatedSubtotal).toBe(140);
  });

  it("un tier sin precios propios nunca es el activo aunque califique por piezas", () => {
    // 5 piezas de una pieza con Regular+Iconic pero SIN Girly: Girly califica
    // por minPieces (las reglas no exigen precios sin minAmount), pero anunciar
    // "Precio Girly" cobrando el fallback Iconic engañaría — el activo es Regular.
    const pricing = calculateOrderPricing(cartTiers, [
      { qty: 5, unitPrices: { t_retail: 140, t_iconic: 100 } },
    ])!;
    expect(pricing.activeTier.tier.id).toBe("t_retail");
    expect(pricing.estimatedSubtotal).toBe(700); // 5 × Regular, sin fallback
    // Girly sigue en pantalla como entrada estimada (fallback Iconic), pero
    // marcada sin precios propios: el drawer no puede llamarla "desbloqueada".
    const girly = pricing.tiers.find((entry) => entry.tier.id === "t_girly")!;
    expect(girly.qualifies).toBe(true);
    expect(girly.hasOwnPrices).toBe(false);
    expect(girly.subtotal).toBe(500); // 5 × 100 (estimación con fallback)
  });

  it("sin precios Regular, el activo es el primer tier con precios propios (etiqueta verdadera)", () => {
    const pricing = calculateOrderPricing(cartTiers, [
      { qty: 2, unitPrices: { t_girly: 120, t_iconic: 100 } },
    ])!;
    expect(pricing.activeTier.tier.id).toBe("t_girly");
    expect(pricing.activeTier.hasOwnPrices).toBe(true);
    expect(pricing.estimatedSubtotal).toBe(240); // 2 × 120, precios propios
  });

  it("líneas sin ningún precio compartido entre tiers no tienen etiqueta honesta → null", () => {
    expect(calculateOrderPricing(cartTiers, [
      { qty: 1, unitPrices: { t_girly: 120 } },
      { qty: 1, unitPrices: { t_iconic: 100 } },
    ])).toBeNull();
  });

  it("carrito mixto que cruza el mínimo Iconic sigue mostrando subtotal y ahorro", () => {
    // El escenario reportado: varias piezas superan el umbral pero alguna
    // pieza no carga precio Iconic — antes todo el bloque se evaporaba.
    const mixed: CartQtyLine[] = [
      { qty: 5, unitPrices: { t_retail: 140, t_girly: 120, t_iconic: 100 } },
      { qty: 2, unitPrices: { t_retail: 200, t_girly: 180 } },
    ];
    const pricing = calculateOrderPricing(cartTiers, mixed)!;
    expect(pricing).not.toBeNull();
    // t_girly califica (5 piezas) y todas las líneas tienen su precio propio.
    expect(pricing.activeTier.tier.id).toBe("t_girly");
    expect(pricing.estimatedSubtotal).toBe(5 * 120 + 2 * 180);
    expect(pricing.savingsVsBase).toBe(5 * (140 - 120) + 2 * (200 - 180));
    expect(pricing.lineBreakdown).toEqual([
      { unitPrice: 120, subtotal: 600 },
      { unitPrice: 180, subtotal: 360 },
    ]);
    // Iconic no califica (la línea 2 no puede probar el mínimo) pero sigue visible.
    expect(pricing.aspirationalTier.qualifies).toBe(false);
    expect(pricing.aspirationalTier.subtotal).toBe(5 * 100 + 2 * 180);
  });

  it("usa Regular por id estable aunque el arreglo llegue reordenado", () => {
    const reordered = [cartTiers[2], cartTiers[0], cartTiers[1]];
    const pricing = calculateOrderPricing(reordered, [{ qty: 5, unitPrices: tenPieces[0].unitPrices }])!;

    expect(REGULAR_TIER_ID).toBe("t_retail");
    expect(pricing.baseTier.tier.id).toBe(REGULAR_TIER_ID);
    expect(pricing.savingsVsBase).toBe(100);
  });

  it("usa el primer tier visible como fallback para tiendas sin Regular canónico", () => {
    const customTiers = cartTiers.filter((tier) => tier.id !== REGULAR_TIER_ID);
    const pricing = calculateOrderPricing(customTiers, [{ qty: 5, unitPrices: tenPieces[0].unitPrices }])!;

    expect(pricing.baseTier.tier.id).toBe("t_girly");
  });
});

// --- #701: recomendación de nivel comercial para el pedido administrativo.
// Recomienda el tier más profundo que califica por contenido (o el base cuando
// ninguno califica), comparado con la tarifa aplicada al pedido.
describe("orderTierRecommendation — recomendación por contenido del pedido", () => {
  it("Regular con 1–4 piezas: sin recomendación", () => {
    expect(orderTierRecommendation(cartTiers, [{ qty: 4, unitPrices: tenPieces[0].unitPrices }], "t_retail")).toBeNull();
  });

  it("5ª pieza: propone Girly (mejora) aunque el pedido esté a Regular", () => {
    expect(orderTierRecommendation(cartTiers, tenPieces, "t_retail")).toEqual({ tierId: "t_girly", direction: "upgrade" });
  });

  it("sin proponer de nuevo cuando ya está aplicado el tier calificado", () => {
    expect(orderTierRecommendation(cartTiers, tenPieces, "t_girly")).toBeNull();
  });

  it("Iconic por monto a precios Iconic (no por subtotal Regular): 12 × $90 = $1,080", () => {
    expect(orderTierRecommendation(cartTiers, [{ qty: 12, unitPrices: tenPieces[0].unitPrices }], "t_girly")).toEqual({ tierId: "t_iconic", direction: "upgrade" });
  });

  it("12 × $140 Regular = $1,680 pero $990 a precio Iconic: NO propone Iconic", () => {
    expect(orderTierRecommendation(cartTiers, [{ qty: 11, unitPrices: tenPieces[0].unitPrices }], "t_retail")?.tierId).toBe("t_girly");
  });

  it("pierde el mínimo tras aplicar Girly: propone bajar al tier que califique", () => {
    expect(orderTierRecommendation(cartTiers, [{ qty: 4, unitPrices: tenPieces[0].unitPrices }], "t_girly")).toEqual({ tierId: "t_retail", direction: "downgrade" });
  });

  it("Iconic aplicado y 22 × $45 Iconic = $990: propone Girly (5 piezas cumplen)", () => {
    const lines: CartQtyLine[] = [{ qty: 22, unitPrices: { t_retail: 70, t_girly: 55, t_iconic: 45 } }];
    expect(orderTierRecommendation(cartTiers, lines, "t_iconic")).toEqual({ tierId: "t_girly", direction: "downgrade" });
  });

  it("respeta tiers ocultos y tier aplicado inexistente: sin recomendación", () => {
    const withHidden = cartTiers.map((t) => (t.id === "t_iconic" ? { ...t, hidden: true } : t));
    expect(orderTierRecommendation(withHidden, [{ qty: 12, unitPrices: tenPieces[0].unitPrices }], "t_girly")).toBeNull();
    expect(orderTierRecommendation(cartTiers, tenPieces, "t_inexistente")).toBeNull();
    expect(orderTierRecommendation(cartTiers, [], "t_retail")).toBeNull();
  });
});
