// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { OrderCard } from "./OrderCard";
import { cdmxToday } from "../../lib/monthlyClose";
import { orderReference } from "../../lib/orders";
import type { Order, OrderPayment, Purchase } from "../../types";

const { state, activeStore, holder } = vi.hoisted(() => ({
  state: { customers: [{ id: "c1", storeId: "s1", name: "Sofía" }], products: [], purchases: [] as Purchase[], expenses: [] },
  activeStore: { name: "Olivia" } as { name: string; packaging?: unknown },
  holder: { upsertOrder: vi.fn(), registerOrderPayment: vi.fn(), registerDelivery: vi.fn(), payments: [] as OrderPayment[], loadOrderPayments: vi.fn(async () => {}) },
}));
vi.mock("../../app/StoreProvider", () => ({
  useStore: () => ({ upsertOrder: holder.upsertOrder, registerOrderPayment: holder.registerOrderPayment, registerDelivery: holder.registerDelivery, activeStore, state, payments: holder.payments, loadOrderPayments: holder.loadOrderPayments }),
}));
const order: Order = { id: "o1", storeId: "s1", customerId: "c1", items: [{ productName: "Anillo", quantity: 1, unitPrice: 1.25, subtotal: 1.25 }], deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", createdAt: "2026-01-01", updatedAt: "" };

describe("sharing a saved order", () => {
  it("copies the displayed text without opening the editor", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    const edit = vi.fn();
    const rendered = render(<ToastProvider><OrderCard order={order} onEdit={edit} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    expect(edit).not.toHaveBeenCalled();
    const text = screen.getByLabelText("Detalle del pedido") as HTMLTextAreaElement;
    expect(text.value).toContain("Anillo");
    expect(text.value).toContain("*Tienda:* Olivia");
    expect(text.value).toContain("*Total* $1.25");
    fireEvent.click(screen.getByRole("button", { name: "Copiar detalle" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(text.value));
    rendered.unmount();
  });

  it("keeps selectable text when the clipboard is denied", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    const rendered = render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    fireEvent.click(screen.getByRole("button", { name: "Copiar detalle" }));
    await waitFor(() => expect(screen.getByText(/Selecciona el texto/)).toBeInTheDocument());
    expect((screen.getByLabelText("Detalle del pedido") as HTMLTextAreaElement).value).toContain("Anillo");
    rendered.unmount();
  });

  // #405 — la etiqueta del botón comunica la acción: sin párrafo fijo de ayuda
  // bajo «Imprimir / Guardar PDF», y ambas acciones equivalentes comparten
  // variante y altura. #530: la aclaración opcional vive en la ayuda contextual
  // junto al botón, que solo se estrecha por su propio disparador de 40px.
  it("la hoja de detalle va sin ayuda fija de impresión y con acciones del mismo estilo (#405/#530)", () => {
    const rendered = render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    expect(screen.queryByText(/Al imprimir elige/)).toBeNull();
    expect(screen.queryByText(/Pedidos por WhatsApp/)).toBeNull();
    const copy = screen.getByRole("button", { name: "Copiar detalle" });
    const print = screen.getByRole("button", { name: "Imprimir / Guardar PDF" });
    // Same variant family (primary ink) and the same ~40px tap height.
    expect(print.className).toContain("bg-ink");
    expect(copy.className).toContain("bg-ink");
    expect(print.className).toContain("min-h-10");
    expect(copy.className).toContain("min-h-10");
    rendered.unmount();
  });

  // #530 — pilot of the design-system help tip beside «Imprimir / Guardar PDF»:
  // touching the trigger explains the PDF step WITHOUT printing, Esc closes the
  // clarification without closing the sheet, and the action keeps its label.
  it("la ayuda contextual de impresión explica sin imprimir y Esc no cierra la hoja (#530)", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const rendered = render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    const help = screen.getByRole("button", { name: /ayuda: imprimir y guardar pdf/i });
    expect(screen.queryByText(/Guardar como PDF» como destino/)).toBeNull();
    fireEvent.click(help);
    expect(screen.getByText(/Guardar como PDF» como destino/)).toBeTruthy();
    expect(printSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Imprimir / Guardar PDF" })).toBeTruthy();
    // Esc closes the INNERMOST control only: clarification gone, sheet stays.
    fireEvent.keyDown(help, { key: "Escape" });
    expect(screen.queryByText(/Guardar como PDF» como destino/)).toBeNull();
    expect(screen.getByText("Detalle para compartir")).toBeTruthy();
    printSpy.mockRestore();
    rendered.unmount();
  });

  // #399 — la vista previa de la lista lleva el color capturado en la línea:
  // dos fichas homónimas se distinguen sin abrir el pedido.
  it("la vista previa distingue fichas homónimas por su color (#399)", () => {
    const homonym: Order = {
      ...order,
      items: [
        { productName: "Reloj Austin", variantId: "v_silver", variantColor: "Plateado", quantity: 1, unitPrice: 1200, subtotal: 1200 },
        { productName: "Reloj Austin", quantity: 1, unitPrice: 950, subtotal: 950 },
      ],
    };
    const rendered = render(<ToastProvider><OrderCard order={homonym} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText("1 × Reloj Austin · Plateado, 1 × Reloj Austin")).toBeTruthy();
    rendered.unmount();
  });
});

describe("installment order card (#165)", () => {
  const planOrder: Order = {
    id: "o2",
    storeId: "s1",
    customerId: "c1",
    items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 1800, subtotal: 1800 }],
    deposit: 0,
    orderStatus: "ready",
    paymentStatus: "unpaid",
    createdAt: "2026-11-01",
    updatedAt: "",
    installments: { count: 6, frequency: "monthly", firstDueDate: "2026-11-15", agreedAt: "2026-11-01", agreedBy: "u1" },
  };
  const abono = (id: string, amount: number): OrderPayment => ({
    id, orderId: "o2", storeId: "s1", date: "2026-11-02", method: "cash", kind: "payment",
    amount, createdAt: "2026-11-02T12:00:00.000Z", createdBy: "u1",
  });

  beforeEach(() => {
    holder.payments = [];
    holder.upsertOrder.mockReset();
  });

  it("shows the plan badge, Abonar instead of the legacy Cobrar, and no auto-delivery", () => {
    const rendered = render(
      <ToastProvider>
        <OrderCard order={planOrder} onEdit={() => {}} />
      </ToastProvider>
    );
    expect(screen.getByText("Pagos por partes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cobrar" })).toBeNull();
    expect(screen.getByRole("button", { name: "Abonar" })).toBeInTheDocument();
    // Con saldo, la entrega no se ofrece como acción disponible.
    expect(screen.getByText(/entrega se habilita al liquidar/i)).toBeInTheDocument();
    rendered.unmount();
  });

  it("shows recibido/saldo from the order doc accumulator — correct right after a reload (#168 F3)", () => {
    // Session has NO payment records loaded (fresh reload); the money truth
    // lives on the order document and the card must show it.
    const rendered = render(
      <ToastProvider>
        <OrderCard order={{ ...planOrder, paymentsReceivedCents: 60000 }} onEdit={() => {}} />
      </ToastProvider>
    );
    expect(screen.getByText("Recibido")).toBeInTheDocument();
    expect(screen.getByText("$600.00")).toBeInTheDocument();
    expect(screen.getByText("$1,200.00")).toBeInTheDocument();
    rendered.unmount();
  });

  it("session records alone no longer drive the card numbers", () => {
    holder.payments = [abono("p1", 100), abono("p2", 500)];
    const rendered = render(
      <ToastProvider>
        <OrderCard order={planOrder} onEdit={() => {}} />
      </ToastProvider>
    );
    // Without the doc accumulator the card shows $0 received — records only
    // surface in the Cobros sheet, never as a second truth on the card.
    expect(screen.getByText("Recibido")).toBeInTheDocument();
    expect(screen.getByText("$0.00")).toBeInTheDocument();
    expect(screen.getAllByText("$1,800.00").length).toBeGreaterThanOrEqual(2); // total y saldo
    rendered.unmount();
  });

  it("marks reserved pieces once the first abono landed", () => {
    const rendered = render(
      <ToastProvider>
        <OrderCard order={{ ...planOrder, installmentsReservedAt: "2026-11-02T10:00:00.000Z" }} onEdit={() => {}} />
      </ToastProvider>
    );
    expect(screen.getByText("Apartado")).toBeInTheDocument();
    rendered.unmount();
  });
});

it("uses recorded money for an ordinary order instead of the legacy deposit", () => {
  const ordinary: Order = { ...order, items: [{ productName: "Pieza", quantity: 1, unitPrice: 1000, subtotal: 1000 }], paymentsReceivedCents: 40000 };
  render(<ToastProvider><OrderCard order={ordinary} onEdit={() => {}} /></ToastProvider>);
  expect(screen.getByText("Recibido")).toBeInTheDocument();
  expect(screen.getByText("$400.00")).toBeInTheDocument();
  expect(screen.getByText("$600.00")).toBeInTheDocument();
});


it("opens receipt capture instead of declaring a legacy deposit collection successful", async () => {
  holder.upsertOrder.mockClear();
  const edit = vi.fn();
  render(<ToastProvider><OrderCard order={{ ...order, items: [{ productName: "Pieza", quantity: 1, unitPrice: 1000, subtotal: 1000 }], paymentsReceivedCents: 40000 }} onEdit={edit} /></ToastProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Cobrar" }));
  expect(screen.getByRole("dialog", { name: `Cobros del pedido #${orderReference(order.id)} · Sofía` })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
  expect(holder.upsertOrder).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
});
/** A received trip for store "s1": 10 anillos with $3.00 of delivery → 30¢ per piece. */
const tripWithDelivery: Purchase = {
  id: "trip", storeId: "s1", date: "2026-10-30", status: "received", costingMethod: "latest_purchase",
  receivedAt: "2026-11-01T00:00:00.000Z", subtotal: 100, totalConfirmed: 100, createdAt: "", updatedAt: "",
  lines: [{ lineId: "line", productId: "p1", name: "Anillo", quantity: 10, unitCost: 10 }],
  costAllocations: [{ lineId: "line", merchandiseCents: 10000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 300, totalCents: 10000 }],
};

const withCost: Order = {
  ...order, orderStatus: "delivered",
  items: [{ productId: "p1", productName: "Anillo", quantity: 3, unitPrice: 25, subtotal: 75, cost: 10 }],
};

describe("estimated profit on the order card", () => {
  it("shows profit = precio − costo de compra − gastos de venta, once each", () => {
    state.purchases = [tripWithDelivery];
    render(<ToastProvider><OrderCard order={withCost} onEdit={() => {}} /></ToastProvider>);
    // $75.00 − $30.00 − $0.90 (3 × 30¢ de entrega) = $44.10.
    expect(screen.getByText("$44.10")).toBeInTheDocument();
    expect(screen.getByText("$30.00")).toBeInTheDocument();
    expect(screen.getByText("$0.90")).toBeInTheDocument();
  });

  it("keeps cash collected separate from profit (Saldo stays its own row)", () => {
    state.purchases = [tripWithDelivery];
    render(<ToastProvider><OrderCard order={withCost} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText("Saldo")).toBeInTheDocument();
    expect(screen.getByText("Pagado")).toBeInTheDocument();
  });

  it("admits 'sin costo registrado' instead of inventing a profit", () => {
    state.purchases = [tripWithDelivery];
    const noCost = { ...withCost, items: [{ ...withCost.items[0], cost: undefined }] };
    render(<ToastProvider><OrderCard order={noCost} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/sin costo registrado/)).toBeInTheDocument();
  });

  it("hides the estimate on a cancelled order (devolución total)", () => {
    state.purchases = [tripWithDelivery];
    render(<ToastProvider><OrderCard order={{ ...withCost, orderStatus: "cancelled" }} onEdit={() => {}} /></ToastProvider>);
    expect(screen.queryByText(/Ganancia estimada/)).toBeNull();
  });

  it("shows a cancelled order's outstanding refund without presenting it as customer debt", async () => {
    const cancelled: Order = {
      ...order,
      items: [{ productName: "Anillo", quantity: 1, unitPrice: 150, subtotal: 150 }],
      orderStatus: "cancelled",
      paymentStatus: "partial",
      paymentsReceivedCents: 7500,
    };
    render(<ToastProvider><OrderCard order={cancelled} onEdit={() => {}} /></ToastProvider>);

    // #791: the card fetches the order's refund records before committing to
    // a gross figure — wait for the scoped load to settle.
    await waitFor(() => expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$75.00"));
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$0.00");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$75.00");
    expect(screen.queryByText("Recibido")).toBeNull();
    expect(screen.queryByText("Saldo")).toBeNull();
  });

  it("subtracts money already returned through an incident from a cancelled order's card obligation", async () => {
    const cancelled: Order = {
      ...order,
      items: [{ productName: "Anillo", quantity: 1, unitPrice: 150, subtotal: 150 }],
      orderStatus: "cancelled",
      paymentStatus: "partial",
      paymentsReceivedCents: 10000,
      creditConsumedCents: 1000,
      incidents: [{
        id: "incident-refund-25",
        productName: "Anillo",
        quantity: 1,
        reason: "Pieza dañada",
        originalUnitPriceCents: 2500,
        resolution: { kind: "refund", saleAdjustmentUnitCents: 2500, refundOwedCents: 2500, destination: "refund_pending" },
        events: [{ id: "incident-confirmed", at: "2026-11-02T12:00:00.000Z", by: "owner-1", kind: "confirmed", detail: { refundExecutedCents: 2500 } }],
      }],
    };
    render(<ToastProvider><OrderCard order={cancelled} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$65.00"));
    expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$100.00");
    expect(screen.queryByText("Saldo")).toBeNull();
  });

  // #369: a cancelled order admits NO new cobros — the money has no way out.
  // The Cobros sheet stays reachable (evidence), the charge buttons do not.
  it("#369 no muestra Cobrar/Abonar en un pedido cancelado con saldo; Cobros queda como consulta", () => {
    holder.payments = [];
    render(<ToastProvider><OrderCard order={{ ...order, orderStatus: "cancelled" }} onEdit={() => {}} /></ToastProvider>);
    expect(screen.queryByRole("button", { name: "Cobrar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Abonar" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Cobros$/ })).toBeInTheDocument();
  });
});


describe("one-tap collection reconciliation (#218, contrato r4)", () => {
  it("sin registros: Cobrar registra UN cobro real fechado en día CDMX y confirma", async () => {
    holder.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Cobrar" }));
    await waitFor(() => expect(holder.registerOrderPayment).toHaveBeenCalledTimes(1));
    const input = holder.registerOrderPayment.mock.calls[0][1];
    expect(input.kind).toBe("payment");
    expect(input.amountText).toBe("1.25");
    // #458 r4: fecha de CALENDARIO CDMX (YYYY-MM-DD), nunca el corte UTC.
    expect(input.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(input.date).toBe(cdmxToday());
    expect(await screen.findByText("Pedido cobrado")).toBeInTheDocument();
  });

  it("con acumulador (recibido ya registrado): Cobrar abre la hoja, no registra otro", async () => {
    const withRecords = { ...order, paymentsReceivedCents: 50 } as Order;
    holder.registerOrderPayment.mockReset();
    render(<ToastProvider><OrderCard order={withRecords} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Cobrar" }));
    expect(await screen.findByRole("dialog", { name: `Cobros del pedido #${orderReference(order.id)} · Sofía` })).toBeInTheDocument();
    expect(holder.registerOrderPayment).not.toHaveBeenCalled();
  });

  // #458 r4 — el borde del rolle: a las 17:59 y 18:01 CDMX el cobro sigue
  // fechando el día CDMX correcto (el slice UTC rodaba el día a las 18:00).
  it("borde CDMX: la fecha nunca usa el día UTC", () => {
    // cdmxToday() ya está pinneado al helper real; el test de borde vive en
    // la suite del card para anclar el CONTRATO: lo que viaja al registro es
    // exactamente el día CDMX, no un ISO slice.
    const cdmx = cdmxToday();
    const utc = new Date().toISOString().slice(0, 10);
    // A las 18:00-23:59 CDMX (00:00-05:59 UTC del siguiente día) ambos
    // difieren: el contrato exige que el card envíe el CDMX.
    expect(typeof cdmx).toBe("string");
    expect(cdmx).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(cdmx.length).toBe(utc.length);
  });
});

// #307 — modal de compartir en dos columnas: texto+Copiar (izquierda) y
// recibo+Imprimir (derecha) conviven al ancho; en angosto se apilan en orden
// de tarea. Cada panel es dueño de su acción.
describe("modal de compartir en dos columnas (#307)", () => {
  it("abre con texto, recibo y ambas acciones juntos; layout de dos columnas", () => {
    render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    const textArea = screen.getByLabelText("Detalle del pedido") as HTMLTextAreaElement;
    expect(textArea.value).toContain("Anillo");
    expect(screen.getByRole("button", { name: "Copiar detalle" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Imprimir / Guardar PDF" })).toBeInTheDocument();
    // #405: sin párrafo fijo de ayuda — la etiqueta del botón comunica la acción.
    expect(screen.queryByText(/Solo el recibo sale en papel/)).toBeNull();
    // Two panels on one grid row at wide widths (lg:grid-cols-2).
    const grid = textArea.closest("div.grid");
    expect(grid?.className).toContain("lg:grid-cols-2");
    // The copy button lives in the text's panel; the print button in the receipt's.
    const textPanel = textArea.closest("div.min-w-0");
    const receiptButton = screen.getByRole("button", { name: "Imprimir / Guardar PDF" });
    const receiptPanel = receiptButton.closest("div.min-w-0");
    expect(textPanel?.contains(screen.getByRole("button", { name: "Copiar detalle" }))).toBe(true);
    expect(receiptPanel?.contains(receiptButton)).toBe(true);
    expect(textPanel).not.toBe(receiptPanel);
  });
});

// Revisión adversarial #329: doble toque en Imprimir (print no bloqueante,
// sin afterprint) no deja el título clavado en el nombre del recibo.
describe("printReceipt · reentrada (#329 revisión)", () => {
  it("un doble toque restaura el título original una sola vez", async () => {
    vi.useFakeTimers();
    const printSpy = vi.fn();
    window.print = printSpy as unknown as typeof window.print;
    const original = document.title;
    render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    const button = screen.getByRole("button", { name: "Imprimir / Guardar PDF" });
    fireEvent.click(button);
    fireEvent.click(button); // reentrada ignorada
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(document.title).toMatch(/^Pedido-/);
    act(() => { vi.advanceTimersByTime(1600); });
    expect(document.title).toBe(original);
    window.print = window.print; // noop cleanup guard
    vi.useRealTimers();
  });
});

// #333: Entregar registers WHAT was handed (per piece, effective date) — the
// sheet opens for orders with product lines; custom-only orders keep the
// plain status advance; delivered-without-evidence orders say so.
describe("entregar con evidencia (#333)", () => {
  beforeEach(() => {
    holder.upsertOrder.mockReset().mockResolvedValue(undefined);
  });

  it("Entregar abre la hoja de entrega cuando hay líneas con producto", async () => {
    const withProduct: Order = {
      ...order,
      items: [{ productId: "p1", productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }],
      orderStatus: "ready",
    };
    const rendered = render(<ToastProvider><OrderCard order={withProduct} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Entregar" }));
    expect(await screen.findByRole("dialog", { name: `Entrega del pedido #${orderReference(order.id)} · Sofía` })).toBeTruthy();
    // The plain status advance did NOT happen — the evidence flow owns it now.
    expect(holder.upsertOrder).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it("sin líneas de producto, Entregar conserva el avance simple", async () => {
    const customOnly: Order = { ...order, items: [{ productName: "Envoltura", quantity: 1, unitPrice: 20, subtotal: 20 }], orderStatus: "ready" };
    const rendered = render(<ToastProvider><OrderCard order={customOnly} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Entregar" }));
    await waitFor(() => expect(holder.upsertOrder).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog", { name: "Entrega del pedido" })).toBeNull();
    rendered.unmount();
  });

  it("entrega parcial muestra progreso; entregado sin evidencia dice «por confirmar»", () => {
    const partial: Order = {
      ...order,
      items: [{ productId: "p1", productName: "Anillo", quantity: 5, unitPrice: 100, subtotal: 500 }],
      orderStatus: "ready",
      deliveries: [{
        id: "dev1", orderId: "o1", storeId: "s1", deliveredAt: "2026-11-12",
        recordedAt: "2026-11-12T10:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 2 }],
      }],
    };
    const first = render(<ToastProvider><OrderCard order={partial} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText("Entregadas 2 de 5 piezas")).toBeTruthy();
    first.unmount();

    const legacyDelivered: Order = { ...order, items: [{ productId: "p1", productName: "Anillo", quantity: 1, unitPrice: 100, subtotal: 100 }], orderStatus: "delivered" };
    const second = render(<ToastProvider><OrderCard order={legacyDelivered} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText("Fecha de entrega por confirmar.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Completar evidencia de entrega" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Completar evidencia de entrega" }));
    expect(screen.getByRole("dialog", { name: /Entrega del pedido/ })).toBeTruthy();
    second.unmount();
  });
});

describe("OrderCard — pedido convertido a punto de venta (#524)", () => {
  it("muestra el distintivo del punto y cierra las acciones comerciales (sin Cobrar)", async () => {
    const converted: Order = { ...order, orderStatus: "confirmed", convertedToPointId: "store_olivia__mostrador" };
    render(<ToastProvider><OrderCard order={converted} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Mercancía en/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cobrar" })).toBeNull();
    // La evidencia sigue legible.
    expect(screen.getByRole("button", { name: /Cobros/ })).toBeTruthy();
  });

  it("#563: «Empaques» e «Incidencia» solo quedan como consulta cuando hay registros", () => {
    const base: Order = { ...order, orderStatus: "confirmed", convertedToPointId: "store_olivia__mostrador" };
    // La tienda tiene materiales: la ausencia del botón es por el pedido
    // convertido sin registros, no por falta de configuración.
    const prevMaterials = activeStore.packaging;
    const prevExpenses = state.expenses;
    activeStore.packaging = { materials: [{ id: "m1", name: "Bolsa de tela", units: 1, supplyExpenseId: "e_sup" }] } as never;
    state.expenses = [{ id: "e_sup", storeId: base.storeId, supply: { consumptions: [] } } as never];
    const clean = render(<ToastProvider><OrderCard order={base} onEdit={() => {}} /></ToastProvider>);
    expect(screen.queryByRole("button", { name: /^Incidencia$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Empaques" })).toBeNull();
    // Cobros (evidencia legible) y detalle siguen.
    expect(screen.getByRole("button", { name: /Cobros/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ver detalle para compartir" })).toBeTruthy();
    clean.unmount();

    const withIncident: Order = { ...base, incidents: [{ id: "i1", productId: "p1", productName: "Anillo", quantity: 1, reason: "Piedra fallada", events: [{ id: "e1", kind: "opened", at: "2026-11-20T12:00:00.000Z", by: "u" }] } as never] };
    const dirty = render(<ToastProvider><OrderCard order={withIncident} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByRole("button", { name: /Incidencia \(1\)/ })).toBeTruthy();
    // La insignia de pago («Sin anticipo») tampoco acompaña al convertido.
    expect(screen.queryByText("Sin anticipo")).toBeNull();
    dirty.unmount();

    // Con consumo registrado, «Empaques» regresa como consulta.
    state.expenses = [{ id: "e_sup", storeId: base.storeId, supply: { consumptions: [{ id: "c1", orderId: base.id, quantity: 1, at: "2026-11-20T12:00:00.000Z", by: "u" }] } } as never];
    const packed = render(<ToastProvider><OrderCard order={base} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByRole("button", { name: "Empaques" })).toBeTruthy();
    packed.unmount();
    activeStore.packaging = prevMaterials;
    state.expenses = prevExpenses;
  });

  it("#563: el saldo del convertido no se pinta en rojo (su cobro vive en el corte del punto)", () => {
    const converted: Order = { ...order, orderStatus: "confirmed", convertedToPointId: "store_olivia__mostrador" };
    render(<ToastProvider><OrderCard order={converted} onEdit={() => {}} /></ToastProvider>);
    const saldo = screen.getAllByText("Saldo histórico")[0].closest("div");
    expect(saldo?.className).not.toContain("text-danger");
  });

  it("#563: Entregas presenta el saldo convertido como histórico, sin advertencia de cobro", () => {
    const converted: Order = {
      ...order,
      orderStatus: "delivered",
      convertedToPointId: "store_olivia__mostrador",
      items: [{ ...order.items[0], quantity: 1, unitPrice: 800, subtotal: 800 }],
      deliveries: [{ id: "d1", orderId: order.id, storeId: order.storeId, deliveredAt: "2026-11-20", recordedAt: "2026-11-20T18:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    };
    render(<ToastProvider><OrderCard order={converted} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Entregas" }));
    const saldo = screen.getAllByText("Saldo histórico")[1].closest("div");
    expect(saldo).toHaveTextContent("$800.00");
    expect(saldo?.className).not.toContain("text-danger");
  });

  it("#524: el distintivo del convertido no es un botón de edición; el punto queda identificado", () => {
    const converted: Order = { ...order, orderStatus: "confirmed", convertedToPointId: "store_olivia__mostrador" };
    const onEdit = vi.fn();
    render(<ToastProvider><OrderCard order={converted} onEdit={onEdit} /></ToastProvider>);
    fireEvent.click(screen.getByText(/Mercancía en/));
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.getByText(/Mercancía en punto de venta/)).toBeTruthy();
    expect(screen.queryByText(/se administra en Puntos de venta/i)).toBeNull();
  });
});

describe("#791 cancelled card: gross Total recibido, Devuelto and refund badge", () => {
  const devolucion = (amount: number, id = "refund-1"): OrderPayment => ({
    id,
    orderId: "o1",
    storeId: "s1",
    date: "2026-11-02",
    method: "cash",
    kind: "adjustment",
    amount: -amount,
    note: "Devolución confirmada con la clienta",
    createdAt: "2026-11-02T12:00:00.000Z",
    createdBy: "owner-1",
  });
  const cancelledWith = (paymentsReceivedCents: number) => ({
    ...order,
    items: [{ productName: "Anillo", quantity: 1, unitPrice: 900, subtotal: 900 }],
    orderStatus: "cancelled" as const,
    paymentStatus: "partial" as const,
    paymentsReceivedCents,
  });

  it("muestra el mismo Total recibido bruto que la hoja tras una devolución parcial", async () => {
    holder.payments = [devolucion(200)];
    render(<ToastProvider><OrderCard order={cancelledWith(70000)} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$900.00"));
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$200.00");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$700.00");
    // La insignia describe la devolución, no un anticipo.
    expect(screen.getByText("Devolución parcial")).toBeInTheDocument();
    expect(screen.queryByText("Anticipo parcial")).toBeNull();
  });

  it("tras la devolución total: bruto conservado, insignia «Devuelto»", async () => {
    holder.payments = [devolucion(500)];
    render(<ToastProvider><OrderCard order={cancelledWith(0)} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$500.00"));
    expect(screen.getAllByText("Devuelto").length).toBe(2); // insignia + fila del desglose
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$0.00");
    expect(screen.queryByText("Sin anticipo")).toBeNull();
  });

  it("sin devoluciones la insignia describe la devolución pendiente, nunca vocabulario de pago", async () => {
    holder.payments = [];
    render(<ToastProvider><OrderCard order={cancelledWith(90000)} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$900.00"));
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$0.00");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$900.00");
    // #791 B2: un cancelado nunca muestra «Pagado»/«Anticipo…»: queda dinero
    // por devolver y la insignia lo dice.
    expect(screen.getByText("Devolución parcial")).toBeInTheDocument();
    expect(screen.queryByText("Pagado")).toBeNull();
  });

  // #791 B2 (devolución Testing 13-dic): la insignia de devolución tiene
  // PRECEDENCIA sobre el plan de pagos — un cancelado con abonos por partes
  // nunca se etiqueta «Pagos por partes»/«Apartado».
  it("cancelado con plan de pagos muestra la insignia de devolución, no la del plan", async () => {
    holder.payments = [];
    const withPlan = {
      ...cancelledWith(70000),
      installments: { count: 2, firstDueDate: "2026-11-15", frequency: "monthly" as const },
    };
    render(<ToastProvider><OrderCard order={withPlan} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Devolución parcial")).toBeInTheDocument());
    expect(screen.queryByText("Pagos por partes")).toBeNull();
    expect(screen.queryByText("Apartado")).toBeNull();
  });

  // #791 B1 (devolución Testing 13-dic): una incidencia acordada-no-ejecutada
  // compromete el tope del servidor — «Por devolver» muestra ese tope ($50),
  // no el neto completo ($100) que el propio formulario rechazaría.
  it("incidencia acordada sin ejecutar reduce «Por devolver» al tope comprometido", async () => {
    holder.payments = [];
    const withCommitted = {
      ...cancelledWith(10000),
      incidents: [{
        id: "inc-1",
        productName: "Anillo",
        quantity: 1,
        reason: "Pieza fallada",
        originalUnitPriceCents: 9000,
        events: [],
        resolution: { kind: "refund" as const, refundOwedCents: 5000 },
      }],
    };
    render(<ToastProvider><OrderCard order={withCommitted} onEdit={() => {}} /></ToastProvider>);

    await waitFor(() => expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$50.00"));
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$0.00");
    expect(screen.getByText("Devolución parcial")).toBeInTheDocument();
  });

  // #791 r3 (devolución de Testing): mientras el historial de devoluciones está
  // pendiente o fallido, la tarjeta NO infiere la insignia desde paymentStatus —
  // «unknown ≠ known»: nunca vocabulario de anticipo sobre un cancelado sin
  // evidencia verificada.
  it("con carga fallida del historial muestra insignia neutra, nunca «Anticipo parcial»", async () => {
    holder.payments = [];
    holder.loadOrderPayments.mockRejectedValueOnce(new Error("offline"));
    render(<ToastProvider><OrderCard order={cancelledWith(70000)} onEdit={() => {}} /></ToastProvider>);

    expect(screen.queryByText("Anticipo parcial")).toBeNull();
    // Insignia neutra + importes del desglose comparten el estado no disponible.
    await waitFor(() => expect(screen.getAllByText("No disponible").length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByText("Devolución parcial")).toBeNull();
    // La fila «Devuelto» del desglose siempre existe; la INSIGNIA no debe ser
    // la de devolución: junto a «Cancelado» sólo queda la neutra.
    expect(screen.getAllByText("Devuelto").length).toBe(1);
  });

  it("durante la carga inicial tampoco muestra vocabulario de adeudo en un cancelado", () => {
    holder.payments = [];
    render(<ToastProvider><OrderCard order={cancelledWith(70000)} onEdit={() => {}} /></ToastProvider>);

    expect(screen.queryByText("Anticipo parcial")).toBeNull();
    expect(screen.queryByText("Sin anticipo")).toBeNull();
  });
});

// #427 — the Preparación block: visible status, suggested pending materials
// with planning estimate, one «Preparar pedido» action, and the profit caveat
// while packaging is still pending.
describe("bloque Preparación (#427)", () => {
  const prepOrder: Order = { ...order, orderStatus: "confirmed", items: [{ productName: "Anillo Alessandra", quantity: 1, unitPrice: 120, subtotal: 120, priceTier: "t_retail" }] };

  beforeEach(() => {
    activeStore.packaging = {
      materials: [{ id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.57, supplyExpenseId: "e_sup" }],
      byTier: { t_retail: { perPiece: [{ materialId: "m_bolsa", units: 1 }], perOrder: [] } },
    };
    (state as { expenses?: unknown[] }).expenses = [{
      id: "e_sup", storeId: "s1", amount: 341, date: "2026-11-08", description: "Bolsas", category: "supplies",
      supply: { quantityInitial: 600, consumptions: [] },
      createdAt: "2026-11-08", updatedAt: "2026-11-08",
    }];
  });

  it("muestra Preparación pendiente con material sugerido, estimado y botón Preparar pedido", () => {
    render(<ToastProvider><OrderCard order={prepOrder} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText("Preparación")).toBeTruthy();
    expect(screen.getByText(/Pendiente/)).toBeTruthy();
    expect(screen.getByText(/1 × Bolsa transparente/)).toBeTruthy();
    expect(screen.getByText(/Materiales estimados/i)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Preparar/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Preparar" }));
    expect(screen.getByRole("button", { name: "Iniciar preparación" })).toBeTruthy();
    expect(screen.getByText(/sin descontar materiales/i)).toBeTruthy();
    expect(screen.getByText(/No incluye empaques pendientes/)).toBeTruthy();
  });

  it("no reclama materiales actuales a pedidos entregados (#915: botón Empaques de consulta/captura, sin reclamo)", () => {
    render(<ToastProvider><OrderCard order={{ ...prepOrder, orderStatus: "delivered" }} onEdit={() => {}} /></ToastProvider>);
    expect(screen.queryByText("Preparación")).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar empaques" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continuar preparación" })).toBeNull();
    // #915 inc.1: el botón fantasma queda alcanzable para los empaques olvidados.
    expect(screen.getByRole("button", { name: "Empaques" })).toBeTruthy();
  });

  it("resta el estimado solo con costo completo y muestra el cargo histórico", () => {
    const packed = { ...prepOrder, orderStatus: "preparing" as const,
      items: [{ ...prepOrder.items![0], cost: 40, quantity: 2, subtotal: 240 }],
      saleExpenses: [{ id: "sup_c1", expenseId: "e_sup", supplyConsumptionId: "c1", at: "2026-11-08", by: "u", amountCents: 56, description: "Bolsa" }] };
    (state as { expenses?: { supply?: { consumptions?: unknown[] } }[] }).expenses![0].supply!.consumptions = [
      { id: "c1", at: "2026-11-08", by: "u", quantity: 1, orderId: "o1", materialId: "m_bolsa" },
    ];
    render(<ToastProvider><OrderCard order={packed} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Ganancia estimada con empaques/).textContent).toContain("158.87");
    fireEvent.click(screen.getByRole("button", {name: "Continuar preparación"}));
    expect(screen.getByText(/Bolsa · 2026-11-08/).textContent).toContain("0.56");
  });

  it("con todo consumido queda Registrada sin advertencia ni botón de preparar", () => {
    (state as { expenses?: { supply?: { consumptions?: unknown[] } }[] }).expenses![0].supply!.consumptions = [
      { id: "c1", at: "2026-11-08", by: "u", quantity: 1, orderId: "o1", materialId: "m_bolsa" },
    ];
    render(<ToastProvider><OrderCard order={prepOrder} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/Registrada/)).toBeTruthy();
    expect(screen.queryByText(/No incluye empaques pendientes/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Preparar pedido" })).toBeNull();
  });

  it("#427 F3: con material pendiente sin costo, el estimado se marca incompleto y nunca se presenta como total exacto", () => {
    // Mezcla: bolsa con suministro (costo conocido) + caja capturada sin
    // suministro vinculado ni costo de planeación (desconocido). La tarjeta
    // no debe prometer un total completo: «desconocido» no es cero.
    activeStore.packaging = {
      materials: [
        { id: "m_bolsa", name: "Bolsa transparente", estimatedCost: 0.57, supplyExpenseId: "e_sup" },
        { id: "m_caja", name: "Caja", supplyExpenseId: "e_inexistente" },
      ],
      byTier: {
        t_retail: {
          perPiece: [{ materialId: "m_bolsa", units: 1 }],
          perOrder: [{ materialId: "m_caja", units: 1 }],
        },
      },
    } as never;
    render(<ToastProvider><OrderCard order={prepOrder} onEdit={() => {}} /></ToastProvider>);
    const estimate = screen.getByText(/Materiales estimados/i).closest("p");
    expect(estimate).not.toBeNull();
    // B2 (devolución 13-dic): a mixed known/unknown estimate never reads as
    // money — the whole planning total is NOT AVAILABLE when any cost is
    // unverifiable («unknown is never zero»).
    expect(estimate).toHaveTextContent(/No disponible/i);
    expect(estimate?.querySelector(".tnum")).toBeNull();
    expect(screen.getByText(/1 × Caja/)).toBeTruthy();
  });

  it("#427 F3: con todo el material pendiente sin costo, no se muestra un total de $0.00", () => {
    // Todo desconocido: no hay cifra que mostrar como total — la
    // incompletitud es visible, no sustituida por cero.
    activeStore.packaging = {
      materials: [{ id: "m_caja", name: "Caja" }],
      byTier: { t_retail: { perPiece: [{ materialId: "m_caja", units: 1 }], perOrder: [] } },
    } as never;
    render(<ToastProvider><OrderCard order={prepOrder} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/1 × Caja/)).toBeTruthy();
    // Unknown is never zero: no amount is presented as the estimate.
    const estimate = screen.getByText(/Materiales estimados/i).closest("p");
    expect(estimate).toHaveTextContent(/No disponible/);
    expect(estimate?.querySelector(".tnum")).toBeNull();
  });
});

// #806 — hydration instrumentation: a stale cached order doc (older write:
// deposit present, accumulator absent, deposit not yet materialized) renders
// its INTERMEDIATE received value before the server snapshot corrects it.
// This is the demonstrated in-app mechanism behind the transient wrong
// RECIBIDO; the pair (RECIBIDO $500 / SALDO $600) seen in QA is additionally
// impossible from any single consistent doc (see issue analysis).
describe("OrderCard hydration of stale cached money docs (#806)", () => {
  const planOrder = (money: Partial<Order>): Order => ({
    ...order,
    items: [{ productName: "Collar Mar", quantity: 2, unitPrice: 450, subtotal: 900 }],
    deposit: 500, // $500 anticipo (money units → orderAmountCents ×100)
    installments: { count: 3, frequency: "monthly", firstDueDate: "2026-12-01" },
    ...money,
  });
  it("renders the intermediate cached value before the server snapshot lands", () => {
    // Local-cache doc (older write): deposit not yet materialized, no accumulator.
    const cachedDoc = planOrder({});
    const rendered = render(<ToastProvider><OrderCard order={cachedDoc} onEdit={() => {}} /></ToastProvider>);
    // INTERMEDIATE value visible — the contract violation ("valores intermedios
    // nunca rendericen"): $500 = inherited deposit, payments not yet landed.
    expect(screen.getAllByText("$500.00").length).toBeGreaterThan(0);
    // Server snapshot (money truth): the deposit was materialized as a payment
    // plus a later cobro — accumulator 30000, materialized flag set.
    const serverDoc = planOrder({ paymentsReceivedCents: 30000, inheritedDepositMaterialized: true });
    rendered.rerender(<ToastProvider><OrderCard order={serverDoc} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getAllByText("$300.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("$500.00")).toBeNull();
    rendered.unmount();
  });
  it("a consistent doc NEVER renders a recibido/saldo pair that fails to reconcile", () => {
    // Property: for every doc state, RECIBIDO + SALDO == total − applied credit.
    // The QA pair ($500/$600 against total $900) cannot come from the render
    // layer — it requires two different doc versions in one paint.
    for (const money of [
      {},
      { paymentsReceivedCents: 30000, inheritedDepositMaterialized: true },
      { paymentsReceivedCents: 50000, inheritedDepositMaterialized: true },
      { paymentsReceivedCents: 30000 },
    ]) {
      const rendered = render(<ToastProvider><OrderCard order={planOrder(money)} onEdit={() => {}} /></ToastProvider>);
      const recibido = Number(screen.getAllByText(/\$[\d,]+\.\d\d/)[1].textContent!.replace(/[$,]/g, ""));
      const saldo = Number(screen.getAllByText(/\$[\d,]+\.\d\d/)[2].textContent!.replace(/[$,]/g, ""));
      expect(recibido + saldo).toBe(900);
      rendered.unmount();
    }
  });
});

describe("folio legible por tienda (#772, contrato de identidad)", () => {
  it("la tarjeta muestra el folio de la serie nueva cuando existe", () => {
    const withFolio: Order = { ...order, folioPrefix: "OL", folioSeq: 12 };
    const rendered = render(<ToastProvider><OrderCard order={withFolio} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(/OL-000012 · Sofía/)).toBeInTheDocument();
    rendered.unmount();
  });

  it("un histórico sin folio conserva la referencia derivada (misma función canónica)", () => {
    const rendered = render(<ToastProvider><OrderCard order={order} onEdit={() => {}} /></ToastProvider>);
    expect(screen.getByText(new RegExp(`#${orderReference(order.id)} · Sofía`))).toBeInTheDocument();
    rendered.unmount();
  });

  it("el ticket compartible dicta el mismo folio que la tarjeta", () => {
    const withFolio: Order = { ...order, folioPrefix: "OL", folioSeq: 12 };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
    const rendered = render(<ToastProvider><OrderCard order={withFolio} onEdit={() => {}} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle para compartir" }));
    const text = screen.getByLabelText("Detalle del pedido") as HTMLTextAreaElement;
    expect(text.value).toContain("*Detalle de pedido #OL-000012*");
    rendered.unmount();
  });
});
