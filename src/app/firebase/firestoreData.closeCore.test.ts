import { describe, expect, it, vi } from "vitest";
import { CloseSourcesConflict, closeStatus } from "../../lib/closeAuthorization";
import { monthlyClose } from "../../lib/monthlyClose";
import { loadCloseCore } from "./firestoreData";

const read = vi.hoisted(() => vi.fn());
vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => name,
  where: (...args: unknown[]) => args,
  query: (name: string, constraint: unknown) => ({ name, constraint }),
  getDocsFromServer: read,
}));

const totals = { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000,
  pendingCostUnits: 0, writeOffCostCents: 5000, writeOffPendingUnits: 0, resultCents: 10000, remainingUnits: 0 };

function load(overrides: object) {
  const cut = { storeId: "s1", pointId: "pt", kind: "corte", status: "pendiente_de_cobro",
    effectiveDate: "2026-11-10", totals, ...overrides };
  read.mockImplementation(async ({ name, constraint }) => {
    expect(constraint).toEqual(["storeId", "==", "s1"]);
    return { metadata: { hasPendingWrites: false },
      docs: name === "pointOperations" ? [{ id: "cut", data: () => cut }] : [] };
  });
  return loadCloseCore("s1");
}

describe("loadCloseCore → monthlyClose", () => {
  it.each([{ totals: undefined }, { effectiveDate: "invalid" }, { totals: { ...totals, grossSaleCents: NaN } },
    { effectiveDate: "2026-10-10", totals: { ...totals, grossSaleCents: NaN } },
    { totals: { ...totals, commissionCents: 0.5 } }])("rejects the whole source before month selection %o", async overrides => {
    await expect(load(overrides)).rejects.toBeInstanceOf(CloseSourcesConflict);
  });

  it.each([{ soldCostCents: 160000.5 }, { pendingCostUnits: 1 }, { soldCostCents: -25000 }])(
    "keeps verified amounts but blocks authorization for %o", async overrides => {
      const core = await load({ totals: { ...totals, ...overrides } });
      const month = { year: 2026, month: 11 };
      const close = monthlyClose({ ...core, storeId: "s1", month, paymentsByOrder: {} });
      expect(close.coverage.pointCortesWithoutCost).toMatchObject([{ corteId: "cut", field: "soldCostCents" }]);
      expect([close.salesCents, close.costCents, close.expensesCents]).toEqual([50000, 0, 15000]);
      // #968: la falta histórica del dato es un aviso consultable — el
      // resultado operativo se calcula con lo registrado y no bloquea.
      const status = closeStatus({ month, today: "2026-12-02", close });
      expect(status.canClose).toBe(true);
      expect(status.notices.length).toBeGreaterThan(0);
    });
});
