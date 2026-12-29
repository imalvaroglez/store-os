// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FilterBar } from "./FilterBar";

describe("FilterBar — #979", () => {
  it("los chips KPI conservan la anatomía de Pedidos: aria-pressed, etiqueta, cifra y pista", () => {
    const onChange = vi.fn();
    render(
      <FilterBar
        chips={{
          value: "active",
          onChange,
          options: [
            { value: "all", label: "Todos", count: 12 },
            { value: "active", label: "Activos", count: 4, hint: <span>Falta cobrar: $120.00</span> },
          ],
        }}
      />
    );
    const all = screen.getByRole("button", { name: /Todos/ });
    const active = screen.getByRole("button", { name: /Activos/ });
    expect(all).toHaveAttribute("aria-pressed", "false");
    expect(active).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("12")).toHaveClass("text-xl");
    expect(screen.getByText("Falta cobrar: $120.00")).toBeInTheDocument();
    fireEvent.click(all);
    expect(onChange).toHaveBeenCalledWith("all");
  });

  it("el grid de chips es canónico: columnas sm según el número de opciones (≥5 → sm:5), móvil siempre 2", () => {
    const { rerender } = render(
      <FilterBar
        chips={{
          value: "all",
          onChange: () => {},
          options: [
            { value: "a", label: "A", count: 1 },
            { value: "b", label: "B", count: 2 },
            { value: "c", label: "C", count: 3 },
          ],
        }}
      />
    );
    const grid = screen.getByText("A").closest(".grid")!;
    expect(grid).toHaveClass("grid-cols-2", "sm:grid-cols-3", "mb-5");

    rerender(
      <FilterBar
        chips={{
          value: "all",
          onChange: () => {},
          options: [
            { value: "a", label: "A", count: 1 },
            { value: "b", label: "B", count: 2 },
            { value: "c", label: "C", count: 3 },
            { value: "d", label: "D", count: 4 },
            { value: "e", label: "E", count: 5 },
          ],
        }}
      />
    );
    expect(screen.getByText("A").closest(".grid")).toHaveClass("sm:grid-cols-5");

    rerender(<FilterBar chips={{ value: "all", onChange: () => {}, options: [{ value: "all", label: "Todos", count: 1 }] }} />);
    expect(screen.getByText("Todos").closest(".grid")).toHaveClass("grid-cols-2", "sm:grid-cols-1");
  });

  it("los controles fluyen en columnas canónicas según su número (2 → sm:2, 3+ → sm:3)", () => {
    const { rerender } = render(
      <FilterBar
        controls={[
          { kind: "select", label: "Tipo de cliente", value: "", onChange: () => {}, options: [{ value: "", label: "Todos los tipos" }] },
          { kind: "search", label: "Buscar clientes", placeholder: "Nombre", value: "", onChange: () => {} },
        ]}
      />
    );
    expect(screen.getByLabelText("Tipo de cliente").closest(".grid")).toHaveClass("sm:grid-cols-2");

    rerender(
      <FilterBar
        controls={[
          { kind: "select", label: "Tipo de cliente", value: "", onChange: () => {}, options: [] },
          { kind: "select", label: "Cliente", value: "", onChange: () => {}, options: [] },
          { kind: "search", label: "Buscar pedidos", value: "", onChange: () => {} },
        ]}
      />
    );
    expect(screen.getByLabelText("Cliente").closest(".grid")).toHaveClass("sm:grid-cols-3");
  });

  it("la fila de acciones es un slot de presentación bajo los controles (estado en el módulo)", () => {
    const toggle = vi.fn();
    render(
      <FilterBar
        controls={[{ kind: "search", label: "Buscar", value: "", onChange: () => {} }]}
        actions={
          <button type="button" aria-pressed={false} onClick={toggle}>
            Por surtir
          </button>
        }
      />
    );
    const row = screen.getByText("Por surtir").closest(".flex-wrap")!;
    expect(row).toHaveClass("flex", "items-center", "gap-2", "mb-5");
    fireEvent.click(screen.getByRole("button", { name: "Por surtir" }));
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Buscar").closest(".grid")).toHaveClass("mb-5");
  });

  it("search delega el valor completo al onChange del módulo (dominio separado de presentación)", () => {
    const onChange = vi.fn();
    render(<FilterBar controls={[{ kind: "search", label: "Buscar", value: "", onChange }]} />);
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "ana" } });
    expect(onChange).toHaveBeenCalledWith("ana");
  });

  it("sin chips ni controles no renderiza bloques vacíos", () => {
    const { container } = render(<FilterBar />);
    expect(container.querySelector(".mb-5")).toBeNull();
  });
});
