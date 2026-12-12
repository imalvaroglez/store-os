import { describe, expect, it } from "vitest";
import { purchaseReviewIssues } from "./purchaseReview";
import type { Product, Purchase } from "../../types";

const now = "2026-01-01T00:00:00.000Z";
const purchase = (over: Partial<Purchase> = {}): Purchase => ({
  id: "p1", storeId: "s1", date: "2026-01-01", lines: [],
  subtotal: 0, tickets: [{ id: "t1", supplierId: "sup1", date: "2026-01-01", discount: 0, shipping: 0, tax: 0, totalConfirmed: 0, folio: "" }],
  createdAt: now, updatedAt: now, ...over,
} as unknown as Purchase);

const line = (unitCost: number) => ({
  lineId: "L1", ticketId: "t1", productId: "prod1", name: "Pieza", quantity: 1, unitCost, createdAt: now, updatedAt: now,
});

describe("#219 Compras — importes en centavos exactos (purchaseReviewIssues)", () => {
  it("conserva la precisión sub-centavo del costo unitario", () => {
    const issues = purchaseReviewIssues(purchase({ lines: [line(10.001)] as never }), {});
    expect(issues.some((i) => i.target === "line:L1" && /centavos|decimales/.test(i.message))).toBe(false);
  });

  it("rechaza descuento/envío/impuestos/total con fracción menor al centavo", () => {
    const base = { lines: [line(10)] as never };
    for (const field of ["discount", "shipping", "tax", "totalConfirmed"] as const) {
      const issues = purchaseReviewIssues(purchase({ ...base, tickets: [{ id: "t1", supplierId: "sup1", date: "2026-01-01", discount: 0, shipping: 0, tax: 0, totalConfirmed: 0, folio: "", [field]: 0.001 }] as never }), {});
      expect(issues.some((i) => i.target === `ticket:t1:${field}` && /centavos|decimales/.test(i.message)), field).toBe(true);
    }
  });

  it("acepta importes grandes VÁLIDOS de dos decimales (regresión H1: 132000.02 / 131072.05)", () => {
    const issues = purchaseReviewIssues(purchase({
      lines: [line(132000.02)] as never,
      tickets: [{ id: "t1", supplierId: "sup1", date: "2026-01-01", discount: 0, shipping: 0, tax: 0, totalConfirmed: 132000.05, folio: "" }] as never,
    }), {});
    expect(issues.some((i) => /centavos|decimales/.test(i.message))).toBe(false);
  });

  it("un costo exacto en centavos no produce el issue nuevo", () => {
    const issues = purchaseReviewIssues(purchase({ lines: [line(10.5)] as never }), {});
    expect(issues.some((i) => i.target === "line:L1" && /centavos|decimales/.test(i.message))).toBe(false);
  });
});

describe("#785 selección de variante para recibir", () => {
  const variantProduct = {
    id: "prod1", storeId: "s1", name: "Anillo Sol", variants: [
      { id: "gold", color: "Dorado", createdAt: now, updatedAt: now, sizes: [
        { id: "size7", size: "7", createdAt: now, updatedAt: now },
      ] },
    ],
  } as Product;

  it("marca el color o la talla ausente de una línea vinculada", () => {
    const colorMissing = purchaseReviewIssues(purchase({ lines: [line(10) as never] }), {}, [variantProduct]);
    expect(colorMissing.some((issue) => issue.target === "variant:L1")).toBe(true);

    const sizeMissing = purchaseReviewIssues(purchase({ lines: [{ ...line(10), variantId: "gold" } as never] }), {}, [variantProduct]);
    expect(sizeMissing.some((issue) => issue.target === "size:L1")).toBe(true);
  });

  it("no marca como pendiente una combinación existente", () => {
    const issues = purchaseReviewIssues(purchase({ lines: [{ ...line(10), variantId: "gold", variantSizeId: "size7" } as never] }), {}, [variantProduct]);
    expect(issues.some((issue) => issue.target === "variant:L1" || issue.target === "size:L1")).toBe(false);
  });

  it("marca la variante obsoleta cuando el producto dejó de venderse por color", () => {
    const plainProduct = {
      id: "prod1", storeId: "s1", name: "Anillo Sol", category: "jewelry", isPublic: false,
      createdAt: now, updatedAt: now, variants: [],
    } as Product;
    const issues = purchaseReviewIssues(purchase({ lines: [{ ...line(10), variantId: "gold" } as never] }), {}, [plainProduct]);

    expect(issues).toContainEqual(expect.objectContaining({
      target: "variant:L1",
      message: expect.stringContaining("Anillo Sol: el producto ya no se vende por color"),
    }));
    expect(issues.find((issue) => issue.target === "variant:L1")?.message).toMatch(/vuelve a vincular el producto/i);
  });
});
