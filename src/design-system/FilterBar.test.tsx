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

  it("el grid de chips es el canónico de la gramática (2 → sm:5, mb-5)", () => {
    render(
      <FilterBar chips={{ value: "all", onChange: () => {}, options: [{ value: "all", label: "Todos", count: 1 }] }} />
    );
    const grid = screen.getByText("Todos").closest(".grid")!;
    expect(grid).toHaveClass("grid-cols-2", "sm:grid-cols-5", "mb-5");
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
