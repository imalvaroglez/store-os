// @vitest-environment jsdom
import { useState } from "react";
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  AnimatedNumber,
  Badge,
  Button,
  Dialog,
  Dropdown,
  DropdownItem,
  CommandPalette,
  ProductImage,
  Reveal,
  SearchSelect,
  SelectField,
  Sheet,
  Skeleton,
  SkeletonCard,
  ToastProvider,
  useToast,
} from "./index";
import { TONE_BADGE, ORDER_STATUS_TONE } from "./tokens";

describe("Badge", () => {
  it("renders children with the tone's badge classes", () => {
    const { container } = render(<Badge tone="success">Cobrado</Badge>);
    expect(screen.getByText("Cobrado")).toBeTruthy();
    expect(container.querySelector("span")?.className).toContain(TONE_BADGE.success);
  });
});

describe("Button", () => {
  it("fires onClick", () => {
    let clicked = false;
    render(<Button onClick={() => (clicked = true)}>Guardar</Button>);
    screen.getByText("Guardar").click();
    expect(clicked).toBe(true);
  });
});

describe("ProductImage", () => {
  it("shows an img when src provided", () => {
    const { container } = render(<ProductImage src="/x.png" alt="p" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/x.png");
  });
  it("shows placeholder emoji when no src", () => {
    const { container } = render(<ProductImage alt="p" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("🛍️");
  });
});

describe("SelectField", () => {
  it("renders options and calls onChange", () => {
    let v = "a";
    render(
      <SelectField
        label="Cat"
        value={v}
        onChange={(n) => (v = n)}
        options={[
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta" },
        ]}
      />
    );
    const select = screen.getByDisplayValue("Alpha") as HTMLSelectElement;
    expect(select).toBeTruthy();
    select.value = "b";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(v).toBe("b");
  });
});

describe("Sheet", () => {
  it("renders nothing when closed", () => {
    const { container } = render(
      <Sheet open={false} onClose={() => {}} title="T">
        body
      </Sheet>
    );
    expect(container.textContent).toBe("");
  });
  it("renders title + close button when open", () => {
    render(
      <Sheet open onClose={() => {}} title="Nuevo">
        body
      </Sheet>
    );
    expect(screen.getByText("Nuevo")).toBeTruthy();
    expect(screen.getByText("body")).toBeTruthy();
    expect(screen.getByLabelText("Cerrar")).toBeTruthy();
  });
});

describe("tokens", () => {
  it("every order status maps to a known tone", () => {
    const tones = Object.values(ORDER_STATUS_TONE);
    expect(tones.every((t) => t in TONE_BADGE)).toBe(true);
  });
});

describe("Toast", () => {
  it("renders a toast when success() is called", () => {
    function Trigger() {
      const toast = useToast();
      return <button onClick={() => toast.success("Guardado")}>go</button>;
    }
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>
    );
    expect(screen.queryByText("Guardado")).toBeNull();
    fireEvent.click(screen.getByText("go"));
    expect(screen.getByText("Guardado")).toBeTruthy();
  });
});

describe("Skeleton", () => {
  it("Skeleton renders an element with aria-busy", () => {
    const { container } = render(<Skeleton />);
    expect(container.firstChild).toBeTruthy();
    expect((container.firstChild as HTMLElement).getAttribute("aria-busy")).toBe("true");
  });
  it("SkeletonCard renders image + text placeholders", () => {
    const { container } = render(<SkeletonCard />);
    expect(container.querySelectorAll("[aria-busy='true']").length).toBeGreaterThanOrEqual(3);
  });
});

describe("AnimatedNumber", () => {
  it("renders the final value formatted as currency", () => {
    // jsdom has no IntersectionObserver; the component falls back to showing
    // the target value immediately when IO is unavailable.
    const { container } = render(<AnimatedNumber value={18420} format="currency" />);
    expect(container.textContent).toContain("$18,420");
  });
  it("renders plain integer when no format", () => {
    const { container } = render(<AnimatedNumber value={1234} />);
    expect(container.textContent).toContain("1,234");
  });
});

describe("Reveal", () => {
  it("renders children (jsdom has no IO; falls back to visible)", () => {
    const { container } = render(
      <Reveal><span>hi</span></Reveal>
    );
    expect(container.textContent).toContain("hi");
  });
});

describe("Dialog", () => {
  it("renders nothing when closed", () => {
    const { container } = render(<Dialog open={false} title="T" onClose={() => {}}><p>x</p></Dialog>);
    expect(container.textContent).toBe("");
  });
  it("renders title and children when open", () => {
    render(<Dialog open title="Borrar" onClose={() => {}}><p>¿Seguro?</p></Dialog>);
    expect(screen.getByText("Borrar")).toBeTruthy();
    expect(screen.getByText("¿Seguro?")).toBeTruthy();
  });
  // #231: a tall dialog must scroll INSIDE the panel — the overlay is fixed
  // and body scroll is locked, so without max-h/overflow the actions at the
  // bottom (e.g. Guardar cliente) are unreachable on mobile viewports.
  it("keeps a tall dialog scrollable so its footer actions stay reachable (#231)", () => {
    render(
      <Dialog open title="Nuevo cliente" onClose={() => {}}>
        {Array.from({ length: 30 }, (_, i) => <p key={i}>Campo {i}</p>)}
        <button>Guardar cliente</button>
      </Dialog>
    );
    const panel = screen.getByRole("dialog");
    expect(panel.className).toContain("max-h-");
    expect(panel.className).toContain("overflow-y-auto");
  });
});

describe("Dropdown", () => {
  it("does not render menu when closed", () => {
    render(
      <Dropdown trigger={<span>t</span>} open={false} onClose={() => {}}>
        <DropdownItem onClick={() => {}}>Editar</DropdownItem>
      </Dropdown>
    );
    expect(screen.queryByText("Editar")).toBeNull();
  });
  it("renders items when open", () => {
    render(
      <Dropdown trigger={<span>t</span>} open onClose={() => {}}>
        <DropdownItem onClick={() => {}}>Editar</DropdownItem>
      </Dropdown>
    );
    expect(screen.getByText("Editar")).toBeTruthy();
  });
});

describe("SearchSelect", () => {
  it("filters, selects with the keyboard, and closes outside", () => {
    let selected = "";
    function Harness() {
      const [value, setValue] = useState("");
      return (
        <SearchSelect
          label="Cliente"
          value={value}
          onChange={setValue}
          onSelect={(option) => { selected = option.value; setValue(option.label); }}
          options={[
            { value: "maria", label: "María López", detail: "5512345678" },
            { value: "carlos", label: "Carlos Ruiz", detail: "5587654321" },
          ]}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "Cliente" });
    fireEvent.focus(input);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.change(input, { target: { value: "Carlos" } });
    expect(screen.getByRole("option", { name: /Carlos Ruiz/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /María López/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(selected).toBe("carlos");
    fireEvent.focus(input);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("shows a styled empty state", () => {
    function Harness() {
      const [value, setValue] = useState("Nada");
      return <SearchSelect label="Producto" value={value} onChange={setValue} onSelect={() => {}} options={[]} />;
    }
    render(<Harness />);
    fireEvent.focus(screen.getByRole("combobox", { name: "Producto" }));
    expect(screen.getByRole("status")).toHaveTextContent("No hay coincidencias");
  });
});

describe("CommandPalette", () => {
  it("renders nothing when closed", () => {
    const { container } = render(
      <CommandPalette open={false} onClose={() => {}} commands={[]} />
    );
    expect(container.textContent).toBe("");
  });
  it("lists commands when open and filters by query", () => {
    render(
      <CommandPalette open onClose={() => {}} commands={[
        { group: "Ir", items: [ { id: "a", label: "Catálogo" }, { id: "b", label: "Pedidos" } ] },
      ]} />
    );
    expect(screen.getByText("Catálogo")).toBeTruthy();
    expect(screen.getByText("Pedidos")).toBeTruthy();
    // type to filter
    const input = screen.getByPlaceholderText("Buscar…") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ped" } });
    expect(screen.queryByText("Catálogo")).toBeNull();
    expect(screen.getByText("Pedidos")).toBeTruthy();
  });
});

describe("Dialog anidado (#304 H2)", () => {
  it("Escape cierra SOLO el diálogo interno; el externo conserva su contenido", async () => {
    let outerClosed = false;
    let innerClosed = false;
    render(
      <Dialog open title="Externo" onClose={() => { outerClosed = true; }}>
        <p>borrador del formulario externo</p>
        <Dialog open title="Interno" onClose={() => { innerClosed = true; }}>
          <p>confirmación</p>
        </Dialog>
      </Dialog>
    );
    fireEvent.keyDown(window, { key: "Escape" });
    // El más interno responde; el externo NO se cierra (el borrador sobrevive).
    expect(innerClosed).toBe(true);
    expect(outerClosed).toBe(false);
  });
});
