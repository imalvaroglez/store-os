// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PointOperation } from "../../types";
import { PointCutDetailDialog } from "./PointCutDialogs";

const corte = {
  id: "corte-corrected", storeId: "store-1", pointId: "point-1", kind: "corte" as const,
  confirmedBy: "owner", confirmedAt: "2026-12-10T12:00:00.000Z", effectiveDate: "2026-12-10",
  lines: [], writeOffs: [], saleAllocations: [], writeOffAllocations: [],
  totals: { grossSaleCents: 10_000, commissionCents: 2_000, netCents: 8_000, soldCostCents: 5_000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 3_000, remainingUnits: 4 },
};

describe("PointCutDetailDialog financial adjustment", () => {
  it("shows reconciled balances and the linked correction and payment history", () => {
    const original = { ...corte, id: "corte-original", status: "anulado" as const };
    const receipt = { id: "cobro-original", kind: "cobro" as const, corteId: original.id, date: "2026-12-11", method: "cash" as const, amountCents: 10_000 };
    const correction = { id: "corr-1", kind: "correccion" as const, corteId: original.id, newCorteId: corte.id, motive: "Precio revisado" };
    render(
      <PointCutDetailDialog
        corte={corte}
        statusLabel="Pendiente de cobro"
        entryById={new Map()}
        payments={[receipt]}
        settlement={{ receivedCents: 10_000, refundedCents: 0, dueCents: 2_000, creditCents: 0 }}
        settlementEvents={[original, receipt, correction, corte] as any}
        storeName="Tienda"
        productNameOf={() => undefined}
        onClose={() => undefined}
        adjustmentDate=""
        adjustmentBusy={false}
        adjustmentError={null}
        onAdjustmentDateChange={() => undefined}
        onApplyAdjustment={() => undefined}
      />
    );
    expect(screen.getByText("Conciliación acumulada")).toBeTruthy();
    expect(screen.getByText("Efectivo recibido")).toBeTruthy();
    expect(screen.getByText("Saldo por cobrar")).toBeTruthy();
    expect(screen.getByText(/Corte reemplazado/)).toBeTruthy();
    expect(screen.getByText(/Corrección · Precio revisado/)).toBeTruthy();
    expect(screen.getByText(/Cobro recibido/)).toBeTruthy();
  });

  it("shows a pending adjustment and requires an explicit open-period date", () => {
    const onApplyAdjustment = vi.fn();
    const onAdjustmentDateChange = vi.fn();
    render(
      <PointCutDetailDialog
        corte={corte}
        statusLabel="Pendiente de cobro"
        entryById={new Map()}
        payments={[]}
        settlement={{ receivedCents: 8_000, refundedCents: 0, dueCents: 0, creditCents: 0 }}
        settlementEvents={[corte as any]}
        storeName="Tienda"
        productNameOf={() => undefined}
        onClose={() => undefined}
        pendingFinancialAdjustment={{
          sourcePeriod: "2026-12", status: "pending", fromCorteId: "corte-original", toCorteId: corte.id,
          delta: { grossSaleCents: -10_000, soldCostCents: -5_000, commissionCents: -2_000, writeOffCostCents: 0, complete: true },
        }}
        adjustmentDate="2027-01-05"
        adjustmentBusy={false}
        adjustmentError={null}
        onAdjustmentDateChange={onAdjustmentDateChange}
        onApplyAdjustment={onApplyAdjustment}
      />
    );

    expect(screen.getByText(/Ajuste financiero pendiente de diciembre de 2026/i)).toBeTruthy();
    expect(screen.getByText(/no mueve piezas ni registra efectivo/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: "2027-01-06" } });
    expect(onAdjustmentDateChange).toHaveBeenCalledWith("2027-01-06");
    fireEvent.click(screen.getByRole("button", { name: "Aplicar ajuste en periodo abierto" }));
    expect(onApplyAdjustment).toHaveBeenCalledWith("2027-01-05");
  });

  it("does not allow applying a delta with unknown costs", () => {
    render(
      <PointCutDetailDialog
        corte={corte}
        statusLabel="Pendiente de cobro"
        entryById={new Map()}
        payments={[]}
        settlement={{ receivedCents: 8_000, refundedCents: 0, dueCents: 0, creditCents: 0 }}
        settlementEvents={[corte as any]}
        storeName="Tienda"
        productNameOf={() => undefined}
        onClose={() => undefined}
        pendingFinancialAdjustment={{
          sourcePeriod: "2026-12", status: "pending", fromCorteId: "corte-original", toCorteId: corte.id,
          delta: { grossSaleCents: -10_000, soldCostCents: null, commissionCents: -2_000, writeOffCostCents: 0, complete: false },
        }}
        adjustmentDate="2027-01-05"
        adjustmentBusy={false}
        adjustmentError={null}
        onAdjustmentDateChange={() => undefined}
        onApplyAdjustment={() => undefined}
      />
    );
    expect(screen.getByRole("button", { name: "Aplicar ajuste en periodo abierto" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/costos sin evidencia completa/i)).toBeTruthy();
  });
});

describe("ordinary cut evidence", () => {
  function openDetail(overrides: Partial<NonNullable<PointOperation["totals"]>>) {
    const cut = { ...corte, totals: { ...corte.totals, ...overrides },
      writeOffs: [{ productId: "p", qty: 1, reason: "Daño" }] };
    render(<PointCutDetailDialog corte={cut} statusLabel="Pendiente de cobro" entryById={new Map()}
      payments={[]} settlement={null} settlementEvents={[cut]} storeName="Tienda" productNameOf={() => undefined}
      onClose={vi.fn()} adjustmentDate="" adjustmentBusy={false} adjustmentError={null}
      onAdjustmentDateChange={vi.fn()} onApplyAdjustment={vi.fn()} />);
  }
  const value = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

  it.each([{ soldCostCents: 160000.5 }, { soldCostCents: Number.MAX_SAFE_INTEGER + 1 },
    { soldCostCents: -1 }, { pendingCostUnits: 1 }])("withholds rejected cost and derived amounts %o", overrides => {
    openDetail(overrides);
    for (const label of ["Costo de mercancía vendida", "Ganancia después de comisión", "Resultado después de bajas"]) {
      expect(value(label)).toBe("Importe no verificable");
    }
    expect(value("Neto para Tienda")).toContain("80.00");
  });

  it.each([{ grossSaleCents: -1 }, { commissionCents: 10001 }, { commissionCents: -1 }, { netCents: 7999 }])(
    "does not repeat an unsupported net in history %o", overrides => {
      openDetail(overrides);
      expect(value("Neto para Tienda")).toBe("Importe no verificable");
      expect(value("Ganancia después de comisión")).toBe("Importe no verificable");
      expect(screen.getByText(/Corte vigente/).textContent).not.toContain("$");
    });

  it("isolates a contradictory write-off from verified profit", () => {
    openDetail({ writeOffPendingUnits: 2 });
    expect(value("Costo de las bajas")).toBe("Importe no verificable");
    expect(value("Resultado después de bajas")).toBe("Importe no verificable");
    expect(value("Ganancia después de comisión")).toContain("30.00");
  });

  it("opens at the date with a scrolling body separate from title and footer", () => {
    openDetail({ soldCostCents: null, pendingCostUnits: 1, resultCents: null });
    expect(value("Ganancia después de comisión")).toBe("Costo pendiente");
    const date = screen.getByText(/Pendiente de cobro/);
    expect(document.activeElement).toBe(date);
    // Keep the initial target in the dialog's tab order, including reverse navigation.
    expect(date.tabIndex).toBe(0);
    expect(Array.from(screen.getByRole("dialog").querySelectorAll("[tabindex], button"))).toEqual([
      date, screen.getByRole("button", { name: "Cerrar" }),
    ]);
    const body = date.closest(".overflow-y-auto");
    expect(body?.contains(screen.getByText("Venta bruta"))).toBe(true);
    expect(body?.contains(screen.getByRole("heading", { name: "Detalle del corte" }))).toBe(false);
    expect(body?.contains(screen.getByRole("button", { name: "Cerrar" }))).toBe(false);
  });
});
