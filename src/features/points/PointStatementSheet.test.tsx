// @vitest-environment jsdom
// #774 — sheet tests: three blocks on screen, WhatsApp share, and the print
// portal. Expected figures come from the seeds, never from the component.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PointStatementSheet } from "./PointStatementSheet";
import { ToastProvider } from "../../design-system";
import type { Order, PointEntry, PointOfSale, PointOperation } from "../../types";

const point: PointOfSale = {
  id: "pt1",
  storeId: "store-1",
  name: "Mostrador centro",
  active: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
} as PointOfSale;

const entries: PointEntry[] = [
  {
    id: "e1",
    storeId: "store-1",
    pointId: "pt1",
    productId: "p1",
    productName: "Blusa",
    entryDate: "2026-12-01",
    createdAt: "2026-12-01T00:00:00.000Z",
    quantity: 3,
    consumedQty: 0,
    markedPriceCents: 10000,
  },
  // Another point's merchandise must never appear (#774 isolation).
  {
    id: "e2",
    storeId: "store-1",
    pointId: "pt2",
    productId: "p2",
    productName: "Falda de otro punto",
    entryDate: "2026-12-01",
    createdAt: "2026-12-01T00:00:00.000Z",
    quantity: 7,
    consumedQty: 0,
    markedPriceCents: 10000,
  },
] as PointEntry[];

const operations: PointOperation[] = [
  {
    id: "c1",
    storeId: "store-1",
    pointId: "pt1",
    kind: "corte",
    confirmedBy: "op-1",
    confirmedAt: "2026-12-05T10:00:00.000Z",
    status: "pendiente_de_cobro",
    lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }],
  },
] as PointOperation[];

const orders: Order[] = [
  {
    id: "o1",
    storeId: "store-1",
    orderStatus: "confirmed",
    createdAt: "2026-12-06T12:00:00.000Z",
    items: [{ productId: "p1", name: "Blusa", quantity: 2, unitPriceCents: 10000 }],
    payments: [],
  },
] as unknown as Order[];

describe("PointStatementSheet (#774)", () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderSheet() {
    return render(
      <ToastProvider>
        <PointStatementSheet
          open
          onClose={() => {}}
          point={point}
          storeId="store-1"
          entries={entries}
          operations={operations}
          orders={orders}
          now="2026-12-12"
        />
      </ToastProvider>,
    );
  }

  it("muestra los tres bloques con completitud y sin mezclar el otro punto", () => {
    renderSheet();
    // Preview + print portal both render it (same single source).
    expect(screen.getAllByText("Existencias — 3 pieza(s)").length).toBe(2);
    expect(screen.getAllByText("Reservadas (vendidas por cobrar) — 2 pieza(s)").length).toBe(2);
    expect(screen.getAllByText("Por surtir — 2 pieza(s) de 1 pedido(s)").length).toBe(2);
    expect(screen.getAllByText(/Corte al 2026-12-12/).length).toBeGreaterThanOrEqual(1);
    // Isolation negative: the other point's skirt never appears.
    expect(screen.queryByText(/Falda de otro punto/)).toBeNull();
    // fin:F1: no price/cost figures on the statement.
    expect(document.body.textContent).not.toContain("$");
  });

  it("comparte por WhatsApp sin destino fijo (contact-picker) con el texto completo", () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    renderSheet();
    openSpy.mockClear?.();
    screen.getByRole("button", { name: "Compartir por WhatsApp" }).click();
    expect(openSpy).toHaveBeenCalledTimes(1);
    const [url, target, features] = openSpy.mock.calls[0];
    expect(url.startsWith("https://wa.me/?text=")).toBe(true);
    expect(target).toBe("_blank");
    expect(features).toBe("noopener,noreferrer");
    const decoded = decodeURIComponent(url.slice("https://wa.me/?text=".length));
    expect(decoded).toContain("*Extracto de inventario — Mostrador centro*");
    expect(decoded).toContain("• Blusa — 3");
  });

  it("monta el portal imprimible con el mismo extracto", () => {
    renderSheet();
    const root = document.getElementById("statement-print-root");
    expect(root).not.toBeNull();
    expect(root!.textContent).toContain("Existencias — 3 pieza(s)");
    expect(document.body.classList.contains("receipt-print-scope")).toBe(true);
  });
});
