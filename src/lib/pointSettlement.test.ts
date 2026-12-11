import { describe, expect, it } from "vitest";
import { pointCutReceipts, pointCutSettlement, pointSettlement } from "./pointSettlement";

describe("pointSettlement — conciliación aprobada de cortes #601", () => {
  it("conserva el cobro original y deja por cobrar el aumento del neto", () => {
    expect(pointSettlement({ netCents: 12_000, receipts: [10_000], refunds: [], creditApplied: [], creditReceived: [] })).toEqual({
      receivedCents: 10_000,
      refundedCents: 0,
      dueCents: 2_000,
      creditCents: 0,
    });
  });

  it("acumula cobros y evita volver a cobrar tras correcciones sucesivas", () => {
    // Original $100; replacement $120; $10 later received; corrected net $90.
    expect(pointSettlement({ netCents: 9_000, receipts: [10_000, 1_000], refunds: [], creditApplied: [], creditReceived: [] })).toEqual({
      receivedCents: 11_000,
      refundedCents: 0,
      dueCents: 0,
      creditCents: 2_000,
    });
  });

  it("retains the residue after partial application and refund", () => {
    // The approved example: $20 credit, apply $5, refund $3 => $12 remains.
    expect(pointSettlement({ netCents: 9_000, receipts: [11_000], refunds: [300], creditApplied: [500], creditReceived: [] })).toEqual({
      receivedCents: 11_000,
      refundedCents: 300,
      dueCents: 0,
      creditCents: 1_200,
    });
  });

  it("recalculates only the remaining credit after a later net correction", () => {
    // $11 received, $5 applied, $3 refunded; corrected net moves from $90 to $100.
    expect(pointSettlement({ netCents: 10_000, receipts: [11_000], refunds: [300], creditApplied: [500], creditReceived: [] })).toEqual({
      receivedCents: 11_000,
      refundedCents: 300,
      dueCents: 0,
      creditCents: 200,
    });
  });

  it("applies incoming credit to the destination without inventing cash", () => {
    expect(pointSettlement({ netCents: 3_000, receipts: [1_000], refunds: [], creditApplied: [], creditReceived: [2_000] })).toEqual({
      receivedCents: 1_000,
      refundedCents: 0,
      dueCents: 0,
      creditCents: 0,
    });
  });

  it("rejects missing, fractional, negative or over-consumed evidence", () => {
    expect(pointSettlement({ netCents: 1_000, receipts: [undefined], refunds: [], creditApplied: [], creditReceived: [] })).toBeNull();
    expect(pointSettlement({ netCents: 1_000, receipts: [1_000.5], refunds: [], creditApplied: [], creditReceived: [] })).toBeNull();
    expect(pointSettlement({ netCents: 1_000, receipts: [-1], refunds: [], creditApplied: [], creditReceived: [] })).toBeNull();
    expect(pointSettlement({ netCents: 1_200, receipts: [1_000], refunds: [1], creditApplied: [], creditReceived: [] })).toBeNull();
    expect(pointSettlement({ netCents: 8_000, receipts: [10_000], refunds: [], creditApplied: [2_001], creditReceived: [] })).toBeNull();
    expect(pointSettlement({ netCents: 8_000, receipts: [10_000], refunds: [2_001], creditApplied: [], creditReceived: [] })).toBeNull();
  });

  it("follows a replacement chain and keeps receipts attached to their original cuts", () => {
    const original = { id: "cut-a", storeId: "s", pointId: "p", kind: "corte", status: "anulado", replacedByCorteId: "cut-b", totals: { netCents: 8_000 } };
    const replacement = { id: "cut-b", storeId: "s", pointId: "p", kind: "corte", status: "anulado", replacesCorteId: "cut-a", replacedByCorteId: "cut-c", totals: { netCents: 9_000 } };
    const active = { id: "cut-c", storeId: "s", pointId: "p", kind: "corte", status: "pendiente_de_cobro", replacesCorteId: "cut-b", totals: { netCents: 10_000 } };
    const oldReceipt = { id: "pay-a", storeId: "s", pointId: "p", kind: "cobro", corteId: "cut-a", amountCents: 8_000 };
    const laterReceipt = { id: "pay-c", storeId: "s", pointId: "p", kind: "cobro", corteId: "cut-c", amountCents: 1_000 };
    expect(pointCutReceipts(active, [original, replacement, active, oldReceipt, laterReceipt])).toEqual({
      effectiveNetCents: 10_000,
      receipts: [oldReceipt, laterReceipt],
    });
    expect(pointCutSettlement(active, [original, replacement, active, oldReceipt, laterReceipt])).toMatchObject({
      receivedCents: 9_000,
      dueCents: 1_000,
      creditCents: 0,
    });
  });

  it("includes linked refunds and applications once in the origin balance", () => {
    const cut = { id: "cut-a", storeId: "s", pointId: "p", kind: "corte", status: "cobrado", totals: { netCents: 9_000 } };
    const receipt = { id: "pay-a", storeId: "s", pointId: "p", kind: "cobro", corteId: "cut-a", amountCents: 11_000 };
    const applied = { id: "apply-a", storeId: "s", pointId: "p", kind: "aplicacion_saldo", corteId: "cut-a", creditFromCorteId: "cut-a", creditToCorteId: "cut-dest", amountCents: 500 };
    const refund = { id: "refund-a", storeId: "s", pointId: "p", kind: "devolucion", corteId: "cut-a", amountCents: 300 };
    const settlement = pointCutSettlement(cut, [cut, receipt, applied, refund]);
    expect(settlement).toMatchObject({
      receivedCents: 11_000,
      refundedCents: 300,
      creditCents: 1_200,
    });
    expect(settlement?.events.map((event) => event.id)).toEqual(["cut-a", "pay-a", "apply-a", "refund-a"]);
  });

  it("returns unknown for a broken correction chain", () => {
    const active = { id: "cut-b", storeId: "s", pointId: "p", kind: "corte", replacesCorteId: "cut-a", totals: { netCents: 1_000 } };
    const parent = { id: "cut-a", storeId: "s", pointId: "p", kind: "corte", status: "anulado", totals: { netCents: 1_000 } };
    expect(pointCutReceipts(active, [active, parent])).toBeNull();
  });
});
