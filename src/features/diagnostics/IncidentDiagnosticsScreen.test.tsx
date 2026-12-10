// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncidentDiagnosticsScreen } from "./IncidentDiagnosticsScreen";

afterEach(() => vi.restoreAllMocks());

describe("IncidentDiagnosticsScreen", () => {
  it("reconstructs #783 and filters its rejection by module and code", () => {
    render(<IncidentDiagnosticsScreen />);
    fireEvent.click(screen.getByRole("button", { name: "Generar secuencia sintética" }));
    const timeline = screen.getByRole("list", { name: "Secuencia de eventos" });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(5);
    expect(within(timeline).getByText("Borrador del pedido recuperado")).toBeTruthy();
    expect(within(timeline).getByText("ORDER_STOCK_UNAVAILABLE")).toBeTruthy();
    expect(within(timeline).getByText(/backend/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Código"), { target: { value: "ORDER_STOCK_UNAVAILABLE" } });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(1);

    fireEvent.change(screen.getByLabelText("Código"), { target: { value: "all" } });
    fireEvent.change(screen.getByLabelText("Módulo"), { target: { value: "inventario" } });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(1);
    expect(within(timeline).getByText("Disponibilidad consultada")).toBeTruthy();
  });

  it("reconstructs #785 with a visible color followed by a rejected receipt", () => {
    render(<IncidentDiagnosticsScreen />);
    fireEvent.change(screen.getByLabelText("Escenario"), { target: { value: "785" } });
    fireEvent.click(screen.getByRole("button", { name: "Generar secuencia sintética" }));

    const timeline = screen.getByRole("list", { name: "Secuencia de eventos" });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(7);
    expect(within(timeline).getByText("Color seleccionado en la captura")).toBeTruthy();
    expect(within(timeline).getByText("PURCHASE_VARIANT_SELECTION_REQUIRED")).toBeTruthy();
    expect(screen.getByText(/no es evidencia de la causa real/i)).toBeTruthy();
  });

  it("downloads the filtered synthetic evidence as a bounded JSON blob", () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:synthetic-evidence");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<IncidentDiagnosticsScreen />);
    fireEvent.click(screen.getByRole("button", { name: "Generar secuencia sintética" }));
    fireEvent.click(screen.getByRole("button", { name: "Exportar JSON sanitizado" }));

    expect(createObjectURL).toHaveBeenCalledOnce();
    const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob.type).toBe("application/json");
    expect(blob.size).toBeGreaterThan(0);
    expect(blob.size).toBeLessThan(12_000);
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-evidence");
    expect(screen.getByRole("status").textContent).toMatch(/5 eventos/);
  });

  it("does not export when no evidence is selected", () => {
    render(<IncidentDiagnosticsScreen />);
    expect(screen.getByRole("button", { name: "Exportar JSON sanitizado" })).toBeDisabled();
  });

  it("reports an export failure without crashing or exposing evidence", () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => { throw new Error("synthetic browser failure"); }),
    });

    render(<IncidentDiagnosticsScreen />);
    fireEvent.click(screen.getByRole("button", { name: "Generar secuencia sintética" }));
    fireEvent.click(screen.getByRole("button", { name: "Exportar JSON sanitizado" }));

    expect(screen.getByRole("status").textContent).toMatch(/no se pudo exportar/i);
  });
});
