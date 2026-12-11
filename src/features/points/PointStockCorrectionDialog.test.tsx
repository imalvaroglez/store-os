// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PointStockCorrectionDialog } from "./PointStockCorrectionDialog";
import type { PointEntry, Product } from "../../types";

const entry: PointEntry = {
  id: "entry-1", storeId: "store-1", pointId: "point-1", productId: "product-1",
  productName: "Perfume", entryDate: "2026-11-22", quantity: 3, consumedQty: 0,
  markedPriceCents: 95000, unitCostCents: 40001, originOperationId: "stock-op-1",
  createdAt: "2026-11-22T12:00:00Z", updatedAt: "2026-11-22T12:00:00Z",
};
const product = {
  id: "product-1", storeId: "store-1", name: "Perfume", quantityOnHand: 5, cost: 400.01,
} as Product;

describe("PointStockCorrectionDialog · #671", () => {
  it("previsualiza valuación histórica exacta y confirma con motivo", async () => {
    const onConfirm = vi.fn().mockResolvedValue({ corrected: true });
    const onClose = vi.fn();
    render(<PointStockCorrectionDialog entry={entry} product={product} onConfirm={onConfirm} onClose={onClose} />);

    expect(screen.getByText("Valuación antes: $1,200.03")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Cantidad corregida"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Precio de etiqueta corregido"), { target: { value: "960" } });
    fireEvent.change(screen.getByRole("textbox", { name: /Motivo de la corrección/ }), { target: { value: "Una pieza se contó por error." } });
    expect(screen.getByText("Valuación después: $800.02")).toBeTruthy();
    expect(screen.getByText("Diferencia al costo histórico: -$400.01")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirmar corrección" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      storeId: "store-1", pointId: "point-1", originalOperationId: "stock-op-1",
      motive: "Una pieza se contó por error.",
      changes: [{
        entryId: "entry-1",
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 96000 },
      }],
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("permite mover la entrada a una variante y talla solo con costo histórico y almacén suficientes", async () => {
    const onConfirm = vi.fn().mockResolvedValue({ corrected: true });
    const variantProduct = {
      ...product,
      variants: [{
        id: "v-cafe", color: "Café", cost: 400.01, quantityOnHand: 0,
        sizes: [{ id: "size-6", size: "6", quantityOnHand: 2, cost: 400.01 }],
      }],
    } as Product;
    render(<PointStockCorrectionDialog entry={entry} product={variantProduct} onConfirm={onConfirm} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Variante corregida"), { target: { value: "v-cafe" } });
    fireEvent.change(screen.getByLabelText("Talla corregida"), { target: { value: "size-6" } });
    fireEvent.change(screen.getByLabelText("Cantidad corregida"), { target: { value: "2" } });
    fireEvent.change(screen.getByRole("textbox", { name: /Motivo de la corrección/ }), { target: { value: "La entrada se registró en talla incorrecta." } });
    expect(screen.getByRole("button", { name: "Confirmar corrección" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corrección" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0].changes[0].after).toMatchObject({
      quantity: 2, variantId: "v-cafe", variantSizeId: "size-6", markedPriceCents: 95000,
    });
  });

  it("bloquea el cambio de variante cuando el estante de origen ya no conserva el costo histórico", () => {
    const staleSourceProduct = {
      ...product,
      cost: 500,
      variants: [{ id: "v-cafe", color: "Café", cost: 400.01, quantityOnHand: 3 }],
    } as Product;
    render(<PointStockCorrectionDialog entry={entry} product={staleSourceProduct} onConfirm={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Variante corregida"), { target: { value: "v-cafe" } });
    fireEvent.change(screen.getByRole("textbox", { name: /Motivo de la corrección/ }), { target: { value: "Se capturó mal el color." } });
    expect(screen.getByRole("button", { name: "Confirmar corrección" })).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toMatch(/costo histórico/i);
  });

  it("mantiene el mismo intento y la captura bloqueada tras una respuesta de red incierta", async () => {
    const onConfirm = vi.fn()
      .mockRejectedValueOnce(new Error("La conexión se interrumpió."))
      .mockResolvedValueOnce({ corrected: true });
    const onClose = vi.fn();
    render(<PointStockCorrectionDialog entry={entry} product={product} onConfirm={onConfirm} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Cantidad corregida"), { target: { value: "2" } });
    fireEvent.change(screen.getByRole("textbox", { name: /Motivo de la corrección/ }), { target: { value: "Una pieza se contó por error." } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corrección" }));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Cantidad corregida")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reintentar corrección" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(onConfirm.mock.calls[1][0]).toEqual(onConfirm.mock.calls[0][0]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("no permite registrar una corrección sin cambio", () => {
    render(<PointStockCorrectionDialog entry={entry} product={product} onConfirm={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: /Motivo de la corrección/ }), { target: { value: "Revisión sin cambios." } });
    expect(screen.getByRole("button", { name: "Confirmar corrección" })).toBeDisabled();
  });
});
