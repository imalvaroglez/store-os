import type { PointOperation } from "../types";

type Totals = NonNullable<PointOperation["totals"]>;

function ordinaryCents(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Ordinary cuts only. Signed financial adjustments have their own contract. */
export function pointCutEvidence(totals: Totals | undefined) {
  const grossSaleCents = ordinaryCents(totals?.grossSaleCents);
  const commission = ordinaryCents(totals?.commissionCents);
  // A missing sale leaves an independently recorded commission visible in a partial close.
  const commissionCents = grossSaleCents !== null && commission !== null && commission > grossSaleCents
    ? null : commission;
  const soldCostCents = totals?.pendingCostUnits === 0 ? ordinaryCents(totals.soldCostCents) : null;
  const writeOffCostCents = totals?.writeOffPendingUnits === 0 ? ordinaryCents(totals.writeOffCostCents) : null;
  const netCents = grossSaleCents !== null && commissionCents !== null && totals?.netCents === grossSaleCents - commissionCents
    ? totals.netCents : null;
  const profitCents = netCents !== null && soldCostCents !== null ? netCents - soldCostCents : null;
  const resultCents = profitCents !== null && writeOffCostCents !== null && Number.isSafeInteger(totals?.resultCents)
    && totals?.resultCents === profitCents - writeOffCostCents ? totals.resultCents : null;
  return { grossSaleCents, commissionCents, soldCostCents, writeOffCostCents, netCents, profitCents, resultCents };
}
