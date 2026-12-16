// #672 — unit tests of the withdrawal-correction preview model: the AC1
// mirror (entries/quantities restored, warehouse and point before/after,
// historical-cost valuation) and the blocking rules (traced balance, sealed
// month, prior correction, missing evidence). Server stays authoritative.
import { describe, expect, it } from "vitest";
import type { PointEntry, PointOperation, Product } from "../../types";
import { shelfQuantity, tracedBalanceExcluding, withdrawCorrectionPreview } from "./pointWithdrawCorrection";

const entry = (over: Partial<PointEntry> & { id: string }): PointEntry => ({
  storeId: "s1",
  pointId: "p1",
  productId: "prod1",
  productName: "Vestido",
  entryDate: "2026-12-01",
  quantity: 10,
  consumedQty: 4,
  markedPriceCents: 50000,
  unitCostCents: 30000,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...over,
});

const retiro = (over: Partial<PointOperation> = {}): PointOperation => ({
  id: "op_retiro",
  storeId: "s1",
  pointId: "p1",
  kind: "retiro",
  confirmedBy: "u1",
  confirmedAt: "2026-12-05T00:00:00Z",
  physicalDate: "2026-12-05",
  units: 4,
  entryAllocations: [{ entryId: "e1", quantity: 4 }],
  ...over,
});

const product = (over: Partial<Product> = {}): Product => ({
  id: "prod1",
  storeId: "s1",
  name: "Vestido",
  quantityOnHand: 6,
  cost: 300,
  createdAt: "",
  updatedAt: "",
  ...over,
} as Product);

describe("tracedBalanceExcluding", () => {
  it("excludes the withdrawal being corrected and subtracts other live holds", () => {
    const entries = [entry({ id: "e1", consumedQty: 10 })];
    const ops = [
      retiro(),
      retiro({ id: "op2", entryAllocations: [{ entryId: "e1", quantity: 6 }] }),
    ];
    expect(tracedBalanceExcluding("e1", entries, ops, "op_retiro")).toBe(4);
  });

  it("counts a non-annulled corte's allocations as holds and ignores annulled ones", () => {
    const entries = [entry({ id: "e1", consumedQty: 10 })];
    const corte = (status: PointOperation["status"]): PointOperation => ({
      id: "corte1",
      storeId: "s1",
      pointId: "p1",
      kind: "corte",
      confirmedBy: "u1",
      confirmedAt: "",
      status,
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "e1", quantity: 2 }] }],
      writeOffAllocations: [],
    });
    expect(tracedBalanceExcluding("e1", entries, [retiro(), corte("anulado")], "op_retiro")).toBe(10);
    expect(tracedBalanceExcluding("e1", entries, [retiro(), corte("cobrado")], "op_retiro")).toBe(8);
  });

  it("releases pieces held by another withdrawal's prior correction", () => {
    const entries = [entry({ id: "e1", consumedQty: 10 })];
    const ops: PointOperation[] = [
      retiro(),
      retiro({ id: "op2", entryAllocations: [{ entryId: "e1", quantity: 6 }] }),
      { id: "corr", storeId: "s1", pointId: "p1", kind: "correccion-retiro", confirmedBy: "u1", confirmedAt: "",
        operationId: "op2", reversions: [{ entryId: "e1", quantity: 6 }] },
    ];
    expect(tracedBalanceExcluding("e1", entries, ops, "op_retiro")).toBe(10);
  });

  it("returns null for a missing entry or non-integer consumedQty", () => {
    expect(tracedBalanceExcluding("eX", [entry({ id: "e1" })], [], "op")).toBeNull();
    expect(tracedBalanceExcluding("e1", [entry({ id: "e1", consumedQty: Number.NaN })], [], "op")).toBeNull();
  });
});

describe("shelfQuantity", () => {
  it("reads plain, variant and size shelves; unknown shelf is null, absent dimension is 0", () => {
    const sized: Product = {
      ...product(),
      quantityOnHand: 7,
      variants: [{ id: "v1", color: "Rojo", quantityOnHand: 3, sizes: [{ id: "z1", size: "M", quantityOnHand: 2 }] }],
    } as Product;
    expect(shelfQuantity(sized)).toBe(7);
    expect(shelfQuantity(sized, "v1")).toBe(3);
    expect(shelfQuantity(sized, "v1", "z1")).toBe(2);
    expect(shelfQuantity(sized, "vX")).toBe(0);
    expect(shelfQuantity(undefined)).toBeNull();
  });
});

describe("withdrawCorrectionPreview", () => {
  const base = (over: {
    entries?: PointEntry[];
    operations?: PointOperation[];
    products?: Product[];
    closedMonths?: string[];
    operation?: PointOperation;
  } = {}) => ({
    operation: over.operation ?? retiro(),
    entries: over.entries ?? [entry({ id: "e1", consumedQty: 4 })],
    operations: over.operations ?? [retiro()],
    products: over.products ?? [product()],
    closedMonths: over.closedMonths ?? [],
  });

  it("AC1: eligible preview with entries, warehouse/point before-after and historical valuation", () => {
    const preview = withdrawCorrectionPreview(base());
    expect(preview.eligible).toBe(true);
    expect(preview.reasons).toEqual([]);
    expect(preview.units).toBe(4);
    expect(preview.allocations).toEqual([
      expect.objectContaining({ entryId: "e1", quantity: 4, before: 6, after: 10, unitCostCents: 30000, valueCents: 120000 }),
    ]);
    expect(preview.totalValueCents).toBe(120000);
    expect(preview.warehouse).toEqual([{ productId: "prod1", before: 6, after: 2 }]);
    expect(preview.pointUnitsBefore).toBe(6);
    expect(preview.pointUnitsAfter).toBe(10);
    expect(preview.physicalDate).toBe("2026-12-05");
    expect(preview.alreadyCorrected).toBe(false);
  });

  it("blocks when the traced balance is gone (later withdrawal consumed the pieces)", () => {
    const preview = withdrawCorrectionPreview(base({
      entries: [entry({ id: "e1", consumedQty: 10 })],
      operations: [retiro(), retiro({ id: "op2", entryAllocations: [{ entryId: "e1", quantity: 7 }] })],
    }));
    expect(preview.eligible).toBe(false);
    expect(preview.reasons.join(" ")).toContain("usadas en movimientos posteriores");
  });

  it("blocks a sealed month, a prior correction and a withdrawal without physical date", () => {
    expect(withdrawCorrectionPreview(base({ closedMonths: ["2026-12"] })).reasons.join(" ")).toContain("cerrado");
    const corrected = withdrawCorrectionPreview(base({
      operations: [retiro(), { id: "corr", storeId: "s1", pointId: "p1", kind: "correccion-retiro",
        confirmedBy: "u1", confirmedAt: "", operationId: "op_retiro", reversions: [] }],
    }));
    expect(corrected.alreadyCorrected).toBe(true);
    expect(corrected.reasons.join(" ")).toContain("ya tiene una corrección");
    const undated = withdrawCorrectionPreview(base({ operation: retiro({ physicalDate: undefined }) }));
    expect(undated.reasons.join(" ")).toContain("no conserva su fecha física");
  });

  it("blocks when the warehouse shelf no longer holds the pieces and when the shelf is unknown", () => {
    const shortShelf = withdrawCorrectionPreview(base({ products: [product({ quantityOnHand: 1 })] }));
    expect(shortShelf.reasons.join(" ")).toContain("ya no tiene las piezas exactas");
    const unknownShelf = withdrawCorrectionPreview(base({ products: [product({ quantityOnHand: undefined })] }));
    expect(unknownShelf.reasons.join(" ")).toContain("no es legible");
  });

  it("keeps total valuation null while any entry cost is unknown — unknown is never zero", () => {
    const preview = withdrawCorrectionPreview(base({
      entries: [entry({ id: "e1", consumedQty: 4, unitCostCents: undefined })],
    }));
    expect(preview.eligible).toBe(true);
    expect(preview.totalValueCents).toBeNull();
    expect(preview.allocations[0].valueCents).toBeNull();
  });

  it("blocks when the original lost its allocations or an entry is missing", () => {
    expect(withdrawCorrectionPreview(base({ operation: retiro({ entryAllocations: undefined }) }))
      .reasons.join(" ")).toContain("no conserva sus asignaciones");
    expect(withdrawCorrectionPreview(base({ entries: [] })).reasons.join(" ")).toContain("ya no está disponible");
  });
});
