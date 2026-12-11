// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToastProvider } from "../../design-system";
import { getCategoryProductImpacts, PricingCategoryApplyPanel } from "./PricingCategoryApplyPanel";
import type { Product, PricingRulesConfig, StorePackaging } from "../../types";

const CATEGORY = "c-rings";
const tiers = [
  { id: "regular", label: "Regular", order: 1 },
  { id: "girly", label: "Girly", order: 2 },
  { id: "iconic", label: "Iconic", order: 3 },
];
const packaging: StorePackaging = {
  materials: [{ id: "bag", name: "Bolsa", estimatedCost: 0.57 }],
  byTier: Object.fromEntries(tiers.map(({ id }) => [id, { perPiece: [{ materialId: "bag", units: 1 }], perOrder: [] }])),
};
const table = (prices: number[]): PricingRulesConfig => ({
  byTier: {},
  byCategory: {
    [CATEGORY]: Object.fromEntries(tiers.map(({ id }, index) => [id, {
      kind: "bands", bands: [{ min: 0, max: 29.36, price: prices[index] }, { min: 29.36, price: 200 }], rounding: "none",
    }])),
  },
});
function product(overrides: Partial<Product> = {}): Product {
  return {
    id: "alessandra", storeId: "s1", name: "Alessandra", categoryIds: [CATEGORY],
    cost: 27.63, prices: { regular: 125, girly: 95, iconic: 45 }, quantityOnHand: 1, status: "published",
    ...overrides,
  } as Product;
}
const apply = vi.fn();
function mount(props: Partial<React.ComponentProps<typeof PricingCategoryApplyPanel>> = {}) {
  return render(<ToastProvider><PricingCategoryApplyPanel
    categoryId={CATEGORY} products={[product()]} tiers={tiers} config={table([120, 90, 60])}
    packaging={packaging} rulesPersisted onApply={apply} {...props}
  /></ToastProvider>);
}

beforeEach(() => { apply.mockReset(); apply.mockResolvedValue(undefined); });

describe("revisión de impacto por categoría (#426)", () => {
  it("cuenta productos y precios distintos por nivel, conserva costo y pide confirmación antes de aplicar", async () => {
    mount();
    expect(screen.getByText(/1 producto con cambios seguros/)).toBeTruthy();
    expect(screen.getByText(/3 precios cambiarían/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    expect(await screen.findByText(/Costo de compra/)).toBeTruthy();
    expect(screen.getByText((_, element) => element?.tagName === "P" && !!element.textContent?.includes("27.63"))).toBeTruthy();
    expect(screen.getByText((_, element) => element?.tagName === "P" && !!element.textContent?.includes("$125") && element.textContent.includes("$120"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Aplicar 3 precios/ }));
    expect(await screen.findByRole("dialog", { name: /Confirmar cambios de precio/ })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain("$125.00");
    expect(screen.getByRole("dialog").textContent).toContain("$120.00");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Aplicar 3 precios/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar y aplicar/ }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0][0]).toEqual([expect.objectContaining({
      id: "alessandra",
      prices: { regular: 120, girly: 90, iconic: 60 },
      expected: expect.objectContaining({ storeId: "s1", cost: 27.63, categoryIds: [CATEGORY] }),
    })]);
    expect(await screen.findByText(/1 producto actualizado/)).toBeTruthy();
  });

  it("confirma los precios guardados aunque la proyección pública quede pendiente", async () => {
    apply.mockResolvedValue({
      updatedIds: ["alessandra"], failedIds: [], unknownIds: [], projectionFailed: true,
    });
    mount();
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Aplicar 3 precios/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar y aplicar/ }));

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("1 producto actualizado");
    expect(status.textContent).toContain("catálogo público pendiente de actualizar");
  });

  it("no muestra borradores como reglas aplicables hasta guardar", () => {
    mount({ rulesPersisted: false });
    expect(screen.getByRole("button", { name: /Revisar cambios/ })).toBeDisabled();
    expect(screen.getByText(/Guarda la tabla para revisar precios/)).toBeTruthy();
  });

  it("muestra el costo faltante como pendiente, nunca como cero", () => {
    const missingCost = product({ id: "missing-cost", name: "Costo pendiente", cost: undefined });
    mount({ products: [product(), missingCost] });
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    expect(screen.getByText(/Costo de compra sin costo registrado/)).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("solo preselecciona precios seguros y conserva la excepción y el precio bajo costo", async () => {
    const exceptional = product({ prices: { regular: 125, girly: 95, iconic: 45 } });
    const config = table([20, 90, 60]);
    config.byProduct = { alessandra: { iconic: { kind: "fixed", amount: 1 } } };
    mount({ products: [exceptional], config });
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    expect(screen.getByText(/Precio especial de esta pieza; se conserva/)).toBeTruthy();
    expect(screen.getByText(/Requieren revisión/)).toBeTruthy();
    const select = screen.getByLabelText("Alessandra") as HTMLInputElement;
    expect(select.checked).toBe(true); // solo tiene un cambio seguro en Girly
    fireEvent.click(screen.getByRole("button", { name: /Seleccionar cambios seguros/ }));
    fireEvent.click(screen.getByRole("button", { name: /Aplicar 1 precio/ }));
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getAllByText(/No se modifican costos ni existencias/).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar y aplicar/ }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0][0][0].prices).toEqual({ girly: 90 });
  });

  it("busca y selecciona solo elegibles dentro del filtro visible", () => {
    const products = [product(), product({ id: "p2", name: "Otra pieza", cost: undefined, prices: {} })];
    mount({ products });
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    fireEvent.change(screen.getByLabelText("Buscar producto"), { target: { value: "Otra" } });
    fireEvent.click(screen.getByRole("button", { name: /Seleccionar cambios seguros \(0\)/ }));
    expect(screen.queryByLabelText("Seleccionar Alessandra")).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it("en el límite de banda usa costo de adquisición y no ofrece costo o empaque incompleto como seguro", () => {
    const atBoundary = product({ cost: 29.36, prices: { regular: 125, girly: 95, iconic: 45 } });
    const impacts = requireImpacts([atBoundary], packaging);
    expect(impacts[0].tiers.map(({ proposed }) => proposed)).toEqual([200, 200, 200]);
    const missingPackaging = { ...packaging, byTier: { regular: packaging.byTier.regular, girly: packaging.byTier.girly } } as StorePackaging;
    const incomplete = requireImpacts([product()], missingPackaging)[0];
    expect(incomplete.safePriceCount).toBe(2);
    expect(incomplete.tiers.find(({ tierId }) => tierId === "iconic")?.reason).toBe("Empaque por pieza incompleto");
  });

  it("no suma el empaque por pedido al costo por pieza y deja el precio igual sin cambios", () => {
    const perOrderOnly = {
      ...packaging,
      byTier: Object.fromEntries(tiers.map(({ id }) => [id, {
        perPiece: [{ materialId: "bag", units: 1 }],
        perOrder: [{ materialId: "bag", units: 1000 }],
      }])),
    };
    const impact = requireImpacts([product({ prices: { regular: 120, girly: 90, iconic: 60 } })], perOrderOnly)[0];
    expect(impact.safePriceCount).toBe(0);
    expect(impact.tiers.every(({ status }) => status === "unchanged")).toBe(true);
  });

  it("rechaza la confirmación si el producto cambió durante la revisión", async () => {
    const view = mount();
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    const changed = product({ updatedAt: "2026-12-05T20:00:00.000Z", cost: 28 });
    view.rerender(<ToastProvider><PricingCategoryApplyPanel categoryId={CATEGORY} products={[changed]} tiers={tiers} config={table([120, 90, 60])} packaging={packaging} rulesPersisted onApply={apply} /></ToastProvider>);
    expect(await screen.findByRole("alert")).toHaveTextContent(/cambiaron durante la revisión/);
    expect(apply).not.toHaveBeenCalled();
  });

  it("muestra por separado el resultado parcial que devuelve la escritura", async () => {
    apply.mockResolvedValueOnce({ updatedIds: ["p1"], failedIds: ["p2"] });
    mount({ products: [product({ id: "p1" }), product({ id: "p2", name: "Anillo 2" })] });
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    fireEvent.click(screen.getByRole("button", { name: /Aplicar 6 precios/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar y aplicar/ }));
    expect(await screen.findByRole("status")).toHaveTextContent(/1 producto actualizado.*1 producto pendiente/);
  });

  it("un error con resultado ambiguo no muestra éxito ni deja selección para reintentar a ciegas", async () => {
    apply.mockRejectedValueOnce(new Error("respuesta perdida"));
    mount();
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    fireEvent.click(screen.getByRole("button", { name: /Aplicar 3 precios/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar y aplicar/ }));
    expect(await screen.findByRole("status")).toHaveTextContent(/Sin resultado confirmado.*1 producto por verificar/);
    expect(screen.getByRole("button", { name: /Aplicar 0 precios/ })).toBeDisabled();
  });

  it("filtra y selecciona un subconjunto por nombre dentro de 300 productos", () => {
    const products = Array.from({ length: 300 }, (_, index) => product({ id: `ring-${index}`, name: `Anillo ${index + 1}` }));
    mount({ products });
    expect(screen.getByText(/300 productos con cambios seguros/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Revisar cambios/ }));
    fireEvent.click(screen.getByRole("button", { name: /Limpiar selección/ }));
    fireEvent.change(screen.getByLabelText("Buscar producto"), { target: { value: "Anillo 299" } });
    expect(screen.getByText("Anillo 299")).toBeTruthy();
    expect(screen.queryByText("Anillo 1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Seleccionar cambios seguros \(1\)/ }));
    expect(screen.getByText(/1 producto · 3 precios/)).toBeTruthy();
  });
});

function requireImpacts(products: Product[], pack: StorePackaging) {
  // Keep the exact production calculator under test without duplicating rules.
  return getCategoryProductImpacts({ categoryId: CATEGORY, products, tiers, config: table([120, 90, 60]), packaging: pack });
}
