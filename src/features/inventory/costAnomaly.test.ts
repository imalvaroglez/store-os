import { describe, expect, it } from "vitest";
import {
  costAnomalyWarnings,
  unconfirmedAnomalyWarnings,
  verifiedHistoricalUnitCosts,
} from "./costAnomaly";
import type { Product, Purchase } from "../../types";

function baseProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: "p1",
    name: "Playera",
    category: "cat",
    price: 180,
    ...overrides,
  } as Product;
}

function historyPurchase(productId: string, unitCost: number, id = "hist-1"): Purchase {
  return {
    id,
    status: "received",
    lines: [
      {
        lineId: "l-h",
        ticketId: "t-h",
        productId,
        name: "Histórico",
        quantity: 5,
        unitCost,
      },
    ],
  } as unknown as Purchase;
}

function draftPurchase(unitCost: number, productId = "p1"): Purchase {
  return {
    id: "draft-1",
    status: "draft",
    tickets: [{ id: "t1" }],
    lines: [
      {
        lineId: "l1",
        ticketId: "t1",
        productId,
        name: "Playera",
        quantity: 10,
        unitCost,
      },
    ],
  } as unknown as Purchase;
}

describe("#651 verifiedHistoricalUnitCosts", () => {
  it("keeps the maximum verified unit cost per product from received purchases only", () => {
    const history = verifiedHistoricalUnitCosts([
      historyPurchase("p1", 32),
      historyPurchase("p1", 40, "hist-2"),
      { ...historyPurchase("p1", 999, "hist-draft"), status: "draft" } as Purchase,
    ]);
    expect(history.get("p1")).toBe(40);
  });

  it("ignores zero costs (unknown ≠ verified cheap history) and keys variants separately", () => {
    const variantLine = {
      lineId: "l-v",
      ticketId: "t-h",
      productId: "p1",
      variantId: "v1",
      name: "Roja",
      quantity: 1,
      unitCost: 25,
    };
    const purchase = {
      id: "hist-v",
      status: "received",
      lines: [
        { lineId: "l-z", ticketId: "t-h", productId: "p2", name: "Gratis", quantity: 2, unitCost: 0 },
        variantLine,
      ],
    } as unknown as Purchase;
    const history = verifiedHistoricalUnitCosts([purchase]);
    expect(history.get("p2")).toBeUndefined();
    expect(history.get("p1:v1")).toBe(25);
    expect(history.has("p1")).toBe(false);
  });
});

describe("#651 costAnomalyWarnings (alert, never block)", () => {
  it("flags a unit cost one order of magnitude above verified history (criterio 1: 32 → 3,200)", () => {
    const warnings = costAnomalyWarnings(
      draftPurchase(3200),
      {},
      [baseProduct({ price: 5000 })],
      new Map([["p1", 32]])
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ lineId: "l1", kind: "order_of_magnitude", unitCost: 3200, reference: 32 });
    expect(warnings[0].message).toContain("3,200");
    expect(warnings[0].message).toContain("32");
  });

  it("flags a unit cost above the lowest sellable price without inventing a threshold", () => {
    const warnings = costAnomalyWarnings(
      draftPurchase(200),
      {},
      [baseProduct({ price: 180 })],
      new Map([["p1", 190]])
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ lineId: "l1", kind: "above_sale_price", unitCost: 200, reference: 180 });
  });

  it("does not flag legitimate values (32 with history 32, below sale price)", () => {
    expect(
      costAnomalyWarnings(draftPurchase(32), {}, [baseProduct()], new Map([["p1", 32]]))
    ).toHaveLength(0);
  });

  it("never invents a reference: no history, no order-of-magnitude warning", () => {
    expect(
      costAnomalyWarnings(draftPurchase(5000), {}, [baseProduct({ price: 9999 })], new Map())
    ).toHaveLength(0);
  });

  it("uses the draft input, not the stale line value, while editing", () => {
    const warnings = costAnomalyWarnings(
      draftPurchase(32),
      { "line:l1": "3200" },
      [baseProduct({ price: 9999 })],
      new Map([["p1", 32]])
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0].unitCost).toBe(3200);
  });

  it("ignores invalid input (the blocking #764 layer owns those)", () => {
    expect(
      costAnomalyWarnings(draftPurchase(32), { "line:l1": "abc" }, [baseProduct()], new Map([["p1", 32]]))
    ).toHaveLength(0);
  });
});

describe("#651 unconfirmedAnomalyWarnings (traceable confirmation)", () => {
  it("keeps warnings whose confirmation no longer matches the edited cost", () => {
    const purchase = {
      ...draftPurchase(3200),
      costAnomalyConfirmations: {
        l1: { reason: "Precio real del proveedor", at: "2026-12-12T00:00:00Z", unitCost: 999, warnings: ["order_of_magnitude"], by: "operator" },
      },
    } as Purchase;
    const warnings = unconfirmedAnomalyWarnings(purchase, {}, [baseProduct({ price: 9999 })], new Map([["p1", 32]]));
    expect(warnings).toHaveLength(1);
  });

  it("suppresses warnings confirmed at the current cost with the same kinds", () => {
    const purchase = {
      ...draftPurchase(3200),
      costAnomalyConfirmations: {
        l1: { reason: "Precio real del proveedor", at: "2026-12-12T00:00:00Z", unitCost: 3200, warnings: ["order_of_magnitude"], by: "operator" },
      },
    } as Purchase;
    expect(unconfirmedAnomalyWarnings(purchase, {}, [baseProduct({ price: 9999 })], new Map([["p1", 32]]))).toHaveLength(0);
  });

  it("re-warns when a new anomaly kind appears on the same line", () => {
    const purchase = {
      ...draftPurchase(3200),
      costAnomalyConfirmations: {
        l1: { reason: "Precio real", at: "2026-12-12T00:00:00Z", unitCost: 3200, warnings: ["order_of_magnitude"], by: "operator" },
      },
    } as Purchase;
    // price 180 < 3200 → above_sale_price joins the warning set.
    const warnings = unconfirmedAnomalyWarnings(purchase, {}, [baseProduct({ price: 180 })], new Map([["p1", 32]]));
    expect(warnings.some((w) => w.kind === "above_sale_price")).toBe(true);
  });
});
