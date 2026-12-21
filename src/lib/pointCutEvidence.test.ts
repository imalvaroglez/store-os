import { describe, expect, it } from "vitest";
import { pointCutEvidence } from "./pointCutEvidence";

const totals = Object.freeze({
  grossSaleCents: 50000, commissionCents: 50000, netCents: 0, soldCostCents: 25000,
  pendingCostUnits: 0, writeOffCostCents: 5000, writeOffPendingUnits: 0, resultCents: -30000, remainingUnits: 0,
});

describe("pointCutEvidence", () => {
  it("preserves zero net, losses and the recorded result without rewriting history", () => {
    expect(pointCutEvidence(totals)).toMatchObject({ netCents: 0, profitCents: -25000, resultCents: -30000 });
    expect(pointCutEvidence({ ...totals, resultCents: -29999 })).toMatchObject({ profitCents: -25000, resultCents: null });
  });

  it("does not invent missing totals or accept an unsafe combined loss", () => {
    expect(Object.values(pointCutEvidence(undefined)).every(value => value === null)).toBe(true);
    expect(pointCutEvidence({ ...totals, soldCostCents: Number.MAX_SAFE_INTEGER,
      resultCents: -Number.MAX_SAFE_INTEGER - 5000 }).resultCents).toBeNull();
  });

  it.each([1, -1, 0.5, NaN])("requires exactly zero pending units for known costs (%s)", units => {
    expect(pointCutEvidence({ ...totals, pendingCostUnits: units, writeOffPendingUnits: units })).toMatchObject({
      soldCostCents: null, writeOffCostCents: null, profitCents: null, resultCents: null, netCents: 0,
    });
  });
});
