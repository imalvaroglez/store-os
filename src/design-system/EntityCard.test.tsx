// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { EntityCard } from "./EntityCard";

describe("EntityCard (document) — #979", () => {
  it("renderiza identidad, badges y meta en la anatomía canónica", () => {
    render(
      <EntityCard
        title=" Pedido #0001 · Ana Torres"
        subtitle="2 × Aretes"
        badges={<span data-testid="badge-stack">Confirmado</span>}
        meta={<span data-testid="meta">2 productos · 3 piezas</span>}
      />
    );
    expect(screen.getByText("Pedido #0001 · Ana Torres").tagName).toBe("H3");
    expect(screen.getByTestId("badge-stack").parentElement).toHaveClass("flex-col", "items-end");
    expect(screen.getByTestId("meta").parentElement).toHaveClass("flex-wrap", "mt-3");
  });

  it("renderiza grupos de dinero con tokens de columnas canónicos", () => {
    render(
      <EntityCard
        title="T"
        money={[
          { columns: "3", rows: [{ label: "Total", children: "$100.00" }, { label: "Pagado", children: "$40.00" }, { label: "Saldo", children: "$60.00", tone: "danger" }] },
          { columns: "2 md:4", rows: [{ label: "Recibido", children: "$40.00" }] },
        ]}
      />
    );
    expect(screen.getByText("Total")).toBeInTheDocument();
    expect(screen.getByText("Saldo")).toBeInTheDocument();
    const groups = screen.getAllByText("Total")[0].closest(".grid")!;
    expect(groups).toHaveClass("grid-cols-3");
    expect(screen.getByText("Recibido").closest(".grid")).toHaveClass("grid-cols-2", "md:grid-cols-4");
  });

  it("el footnote vive DENTRO de la celda de su estadística", () => {
    render(
      <EntityCard
        title="T"
        money={[{ rows: [{ label: "Total", children: "$100.00", footnote: <p data-testid="footnote">total efectivo $90.00</p> }] }]}
      />
    );
    const cell = screen.getByTestId("footnote").parentElement!;
    expect(cell).toHaveClass("min-w-0");
    expect(cell.textContent).toContain("Total");
  });

  it("preserva el orden canónico: identity → meta → money → notes → content → flags → actions", () => {
    const { container } = render(
      <EntityCard
        title="T"
        meta={<span data-testid="meta">meta</span>}
        money={[{ rows: [{ label: "Total", children: "$1" }] }]}
        notes={<p data-testid="notes">nota</p>}
        content={<div data-testid="content">preparación</div>}
        flags={<span data-testid="flags">banderas</span>}
        actions={<span data-testid="actions">acción</span>}
      />
    );
    const order = ["meta", "notes", "content", "flags", "actions"].map(
      (id) => container.querySelector(`[data-testid="${id}"]`)!
    );
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("la banda primaria apila main+aside en un eje y el footnote debajo", () => {
    render(
      <EntityCard
        title="T"
        actions={<span>Editar</span>}
        primaryActions={{
          main: <button type="button">Entregar</button>,
          aside: <button type="button">Cobrar</button>,
          footnote: <p data-testid="held">La entrega se habilita al liquidar.</p>,
        }}
      />
    );
    const band = screen.getByTestId("held").parentElement!;
    expect(band).toHaveClass("flex-col", "gap-2", "mt-3");
    const row = screen.getByText("Entregar").parentElement!;
    expect(row).toHaveClass("flex", "gap-2");
    expect(row).toContainElement(screen.getByText("Cobrar"));
  });

  it("sin primaryActions relevante no renderiza la banda vacía", () => {
    const { container } = render(<EntityCard title="T" primaryActions={{}} />);
    expect(container.querySelector(".flex-col.gap-2.mt-3")).toBeNull();
  });

  it("la imagen va junto a la identidad y el menú esquina es click-safe (stopPropagation propiedad de la primitiva)", () => {
    const onOpen = vi.fn();
    const menuItem = vi.fn();
    render(
      <EntityCard
        title="Aretes coral"
        image={{ src: "/x.jpg", alt: "Aretes coral" }}
        menu={<button type="button" onClick={menuItem}>Acciones</button>}
        badges={<span>Publicado</span>}
        onOpen={onOpen}
        keyboardActionLabel="Editar Aretes coral"
      />
    );
    const identity = screen.getByText("Aretes coral").closest(".min-w-0")!;
    const identityRow = identity.parentElement!;
    expect(identityRow).toHaveClass("flex", "items-start", "gap-3");
    expect(identityRow.querySelector("img")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Acciones" }));
    expect(menuItem).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("la fila de acciones de document también es click-safe (una tarjeta con onOpen no abre por sus acciones)", () => {
    const onOpen = vi.fn();
    render(
      <EntityCard
        title="T"
        actions={<button type="button" onClick={onOpen}>Historial</button>}
        onOpen={onOpen}
        keyboardActionLabel="Editar T"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Historial" }));
    // El click del botón SÍ dispara su propia acción y NO burbujea al onOpen
    // de la tarjeta: una sola llamada, la del botón.
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("delega onOpen + keyboardActionLabel en el patrón Card (el sr-only es el ÚNICO camino de teclado)", () => {
    const onOpen = vi.fn();
    render(<EntityCard title="T" onOpen={onOpen} keyboardActionLabel="Abrir pedido" />);
    const srButton = screen.getByRole("button", { name: "Abrir pedido" });
    fireEvent.click(srButton);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // Anti doble-activación: con sr-only presente, el keydown del contenedor
    // queda apagado — un Enter sobre la tarjeta no abre dos veces.
    fireEvent.keyDown(screen.getByText("T"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("EntityCard (profile) — #979", () => {
  it("dinero apilado a la derecha y acciones protegidas contra doble activación", () => {
    const onOpen = vi.fn();
    const menu = vi.fn();
    render(
      <EntityCard
        variant="profile"
        title="Ana Torres"
        subtitle="55 1234 5678 · 3 pedidos"
        meta={<span data-testid="meta">Emprendedora</span>}
        moneyRows={[{ label: "Vendido", children: "$500.00" }, { label: "Falta cobrar", children: "$100.00", tone: "danger" }]}
        actions={<button type="button" onClick={menu}>Acciones</button>}
        onOpen={onOpen}
        keyboardActionLabel="Editar a Ana Torres"
      />
    );
    const stack = screen.getByText("Vendido").closest(".space-y-1")!;
    expect(stack).toHaveClass("text-right");
    fireEvent.click(screen.getByText("Acciones"));
    expect(menu).toHaveBeenCalledTimes(1);
    // El click del menú NO abre la tarjeta (stopPropagation propiedad de la primitiva).
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Editar a Ana Torres" })).toBeInTheDocument();
  });

  it("profile sin moneyRows ni actions no renderiza columnas vacías", () => {
    render(<EntityCard variant="profile" title="Solo nombre" subtitle="1 pedido" />);
    expect(screen.getByText("Solo nombre").tagName).toBe("H3");
    expect(document.querySelector(".space-y-1")).toBeNull();
  });
});
