// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import type { Purchase } from "../../types";
import { PurchaseForm } from "./PurchaseForm";
import { StalePurchaseError } from "../../app/firebase/firestoreData";
import * as diagnostics from "../../app/firebase/incidentDiagnostics";

const { upsertPurchase, upsertProduct, receivePurchase, adjustReceivedPurchase, classifyPurchasePayment, openPurchasePdf, activeStore, state, createDraftProductsForPurchase } = vi.hoisted(() => ({
  upsertPurchase: vi.fn().mockResolvedValue(undefined),
  createDraftProductsForPurchase: vi.fn().mockResolvedValue(undefined),
  upsertProduct: vi.fn().mockResolvedValue(undefined),
  receivePurchase: vi.fn().mockResolvedValue("received"),
  adjustReceivedPurchase: vi.fn(),
  classifyPurchasePayment: vi.fn().mockResolvedValue(undefined),
  openPurchasePdf: vi.fn(),
  activeStore: { id: "olivia", name: "Olivia", type: "inventory_tiered" as const },
  state: {
    purchases: [] as Purchase[],
    expenses: [],
    suppliers: [],
    products: [{
      id: "ring", storeId: "olivia", name: "Anillo", cost: 99,
      quantityOnHand: 3, createdAt: "", updatedAt: "",
    }, {
      id: "foreign", storeId: "another_store", name: "Anillo de otra tienda", cost: 25,
      quantityOnHand: 2, createdAt: "", updatedAt: "",
    }],
  },
}));

vi.mock("../../app/StoreProvider", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../app/StoreProvider")>(),
  useStore: () => ({ state, activeStore, upsertPurchase, upsertProduct, receivePurchase, adjustReceivedPurchase, classifyPurchasePayment, createDraftProductsForPurchase, authUser: { uid: "operator-1" }, cloud: true }),
}));
vi.mock("../../app/firebase/purchaseDocument", () => ({ openPurchasePdf }));

function purchase(): Purchase {
  return {
    id: "purchase", storeId: "olivia", date: "2026-10-30", status: "draft",
    lines: [{ lineId: "line", productId: "", name: "Pieza del ticket", quantity: 4, unitCost: 16.45 }],
    subtotal: 65.8, totalConfirmed: 65.8, createdAt: "", updatedAt: "",
  };
}

function open(value = purchase()) {
  render(<ToastProvider><PurchaseForm purchase={value} onDone={() => {}} /></ToastProvider>);
}

beforeEach(() => { createDraftProductsForPurchase.mockClear().mockResolvedValue(undefined); upsertPurchase.mockClear(); upsertProduct.mockReset().mockResolvedValue(undefined); receivePurchase.mockReset().mockResolvedValue("received"); adjustReceivedPurchase.mockReset().mockResolvedValue(undefined); openPurchasePdf.mockReset().mockResolvedValue("blob:original"); });
afterEach(() => vi.unstubAllEnvs());

function enableDiagnosticCapture() {
  vi.stubEnv("DEV", true);
  vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "store-os-dev");
  vi.stubEnv("VITE_STORE_OS_DIAGNOSTICS_ENABLED", "true");
}

it("starts a manual purchase without offering PDF import", () => {
  open({ ...purchase(), lines: [], subtotal: 0, totalConfirmed: 0 });
  expect(screen.getByRole("button", { name: "+ Agregar línea" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Importar pedido (PDF)" })).not.toBeInTheDocument();
  expect(screen.queryByText(/importa su PDF/)).not.toBeInTheDocument();
});

it("records the real purchase editor opening with an operation id and session", async () => {
  enableDiagnosticCapture();
  const report = vi.spyOn(diagnostics, "reportOperationalEvents").mockResolvedValue(undefined);
  open();
  await waitFor(() => expect(report).toHaveBeenCalled());
  expect(report.mock.calls[0][0]).toMatchObject({ operation: "purchase", storeId: "olivia" });
  expect(report.mock.calls[0][1]).toMatch(/^ses_[a-f0-9]{32}$/);
  expect(report.mock.calls[0][0].sessionId).toBe(report.mock.calls[0][1]);
  expect(report.mock.calls[0][2][0]).toMatchObject({ type: "editor_create_opened" });
  report.mockRestore();
});

it("opens the document for a purchase stored before ticket-level references", async () => {
  const path = "purchases/olivia/original.pdf";
  const view = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    open({ ...purchase(), origin: "pdf", documentPath: path });
    fireEvent.click(screen.getByRole("button", { name: "Ver documento original" }));
    expect(openPurchasePdf).toHaveBeenCalledWith(path);
    await waitFor(() => expect(view).toHaveBeenCalledWith("blob:original", "_blank"));
  } finally {
    view.mockRestore();
  }
});

describe("sale expenses and post-reception adjustments (FER-02)", () => {
  function receivedPurchase(): Purchase {
    return {
      ...purchase(),
      status: "received",
      receivedAt: "2026-11-01T12:00:00Z",
      costingMethod: "latest_purchase",
      tickets: [{ id: "ticket:purchase", totalConfirmed: 65.8 }],
      lines: [{ lineId: "line", ticketId: "ticket:purchase", productId: "ring", name: "Pieza del ticket", quantity: 4, unitCost: 16.45 }],
      costAllocations: [{ lineId: "line", merchandiseCents: 6580, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 6580 }],
    };
  }

  it("explains a sale expense per piece without offering it as inventory cost", async () => {
    open();
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar gasto" }));
    fireEvent.change(screen.getByLabelText("Tipo de gasto"), { target: { value: "customer_delivery" } });
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "25" } });
    expect(screen.getByText(/Se reparte entre las piezas del viaje y se cuenta al vender/)).toBeVisible();
    expect(screen.queryByLabelText("Costo del inventario")).not.toBeInTheDocument();
    // The cost card shows the sale allocation without touching piece cost.
    expect(screen.getByText("Gastos de venta repartidos")).toBeVisible();
    expect(screen.getAllByText("$25.00").length).toBeGreaterThan(1);
    expect(screen.getByText("Costo completo de las piezas").parentElement).toHaveTextContent("$65.80");
  });

  it("adds a sale expense after receiving and keeps the received evidence intact", async () => {
    enableDiagnosticCapture();
    const report = vi.spyOn(diagnostics, "reportOperationalEvents").mockResolvedValue(undefined);
    const value = receivedPurchase();
    adjustReceivedPurchase.mockResolvedValueOnce({
      ...value,
      saleCostAdjustments: [{ id: "adj1", at: "2026-11-02T12:00:00Z", category: "customer_delivery", amount: 25, allocations: [{ lineId: "line", saleExpenseCents: 2500 }] }],
    });
    open(value);
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar gasto después de recibir" }));
    fireEvent.change(screen.getByLabelText("Tipo de gasto"), { target: { value: "customer_delivery" } });
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    await waitFor(() => expect(adjustReceivedPurchase).toHaveBeenCalledOnce());
    const [purchaseArg, expenseArg] = adjustReceivedPurchase.mock.calls[0];
    expect(purchaseArg.id).toBe("purchase");
    expect(expenseArg).toMatchObject({ category: "customer_delivery", amount: 25 });
    expect(expenseArg.id).toBeTruthy();
    const diagnosticContext = adjustReceivedPurchase.mock.calls[0][2];
    expect(diagnosticContext.operation).toBe("receiving");
    expect(report.mock.calls.some((call) => call[0].operationId === diagnosticContext.operationId && call[2].some((event) => event.type === "save_succeeded"))).toBe(true);
    // The append-only entry is visible with its exact allocation.
    expect(screen.getByText(/Entrega a clienta/)).toBeVisible();
    expect(screen.getAllByText("$25.00").length).toBeGreaterThan(0);
    expect(screen.getByText(/repartido entre 4 piezas/)).toBeVisible();
    // The original inventory snapshot stays untouched.
    expect(screen.getByText("Costo completo de las piezas").parentElement).toHaveTextContent("$65.80");
    report.mockRestore();
  });

  it("rejects a late expense without a positive amount", async () => {
    open(receivedPurchase());
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar gasto después de recibir" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    expect(screen.getByText("Escribe un importe mayor que cero.")).toBeVisible();
    expect(adjustReceivedPurchase).not.toHaveBeenCalled();
  });

  it("explains a Firestore failure when saving the late expense", async () => {
    adjustReceivedPurchase.mockRejectedValueOnce(Object.assign(new Error("Missing or insufficient permissions"), { code: "permission-denied" }));
    open(receivedPurchase());
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar gasto después de recibir" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar gasto" }));
    await waitFor(() => expect(screen.getByText("No se pudo guardar el gasto. Revisa tu conexión e intenta de nuevo.")).toBeVisible());
  });
});

describe("purchase amount entry", () => {
  it("uses the visible purchase line labels as the accessible names", () => {
    open();
    expect(screen.getByRole("textbox", { name: "Producto del ticket" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Costo por pieza" })).toBeVisible();
  });

  it("keeps the decimal separator when entering a cost one key at a time", async () => {
    open();
    const cost = screen.getByLabelText("Costo por pieza") as HTMLInputElement;
    fireEvent.change(cost, { target: { value: "" } });
    for (const char of "16.45") fireEvent.change(cost, { target: { value: cost.value + char } });
    expect(cost).toHaveValue("16.45");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0].unitCost).toBe(16.45);
  });

  it("preserves the purchase cost when linking a product with a different stored cost", async () => {
    open();
    const search = screen.getByRole("combobox", { name: "Producto en Store OS" });
    fireEvent.change(search, { target: { value: "Anillo" } });
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1);
    fireEvent.click(screen.getByRole("option", { name: /Anillo/ }));
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("16.45");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "ring", unitCost: 16.45 });
  });

  it.each([0, 16.45])("preserves an explicit %s cost and unresolved imported semantics when linking", async (amount) => {
    const value = purchase();
    value.lines[0] = { ...value.lines[0], unitCost: amount, sourceAmount: 80, sourceAmountType: "unknown" };
    open(value);
    fireEvent.change(screen.getByRole("combobox", { name: "Producto en Store OS" }), { target: { value: "Anillo" } });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Producto en Store OS" }), { key: "Enter" });
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue(String(amount));
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "ring", unitCost: amount, sourceAmountType: "unknown" });
  });

  it("keeps adjustment decimals while editing and saves numeric amounts", async () => {
    open();
    for (const label of ["Descuento", "Envío", "Impuestos", "Total pagado"]) {
      const input = screen.getByLabelText(label, { exact: true }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "" } });
      for (const char of "0.50") fireEvent.change(input, { target: { value: input.value + char } });
      expect(input).toHaveValue("0.50");
    }
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].tickets[0]).toMatchObject({ discount: 0.5, shipping: 0.5, tax: 0.5, totalConfirmed: 0.5 });
  });
  it("lets the operator clear and type 70 pieces without restoring an unwanted leading one", async () => {
    enableDiagnosticCapture();
    const report = vi.spyOn(diagnostics, "reportOperationalEvents").mockResolvedValue(undefined);
    open();
    const quantity = screen.getByLabelText("Cantidad", { exact: true }) as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: "" } });
    expect(quantity).toHaveValue("");
    for (const char of "70") fireEvent.change(quantity, { target: { value: quantity.value + char } });
    expect(quantity).toHaveValue("70");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0].quantity).toBe(70);
    await waitFor(() => expect(report.mock.calls.some((call) => call[2].some((event) => event.type === "draft_saved"))).toBe(true));
    const saveContext = report.mock.calls.find((call) => call[2].some((event) => event.type === "draft_saved")!)![0];
    expect(upsertPurchase.mock.calls[0][3].operationId).toBe(saveContext.operationId);
    report.mockRestore();
  });
  it("does not save an invalid visible amount as a silent zero", () => {
    open();
    fireEvent.change(screen.getByLabelText("Costo por pieza"), { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    expect(upsertPurchase).not.toHaveBeenCalled();
    expect(screen.getByText("Revisa los importes y las cantidades que estás escribiendo.")).toBeVisible();
  });
  it("explains a Firebase receipt failure in Spanish and keeps the purchase open", async () => {
    enableDiagnosticCapture();
    const report = vi.spyOn(diagnostics, "reportOperationalEvents").mockResolvedValue(undefined);
    receivePurchase.mockRejectedValueOnce(Object.assign(new Error("Missing or insufficient permissions"), { code: "permission-denied" }));
    const value = purchase();
    value.lines[0].productId = "ring";
    open(value);
    fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
    await waitFor(() => expect(screen.getByText("No se pudo recibir la mercancía. Intenta de nuevo.")).toBeVisible());
    expect(screen.queryByText("Missing or insufficient permissions")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("16.45");
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("16.45");
    await waitFor(() => expect(report.mock.calls.some((call) => call[2].some((event) => event.type === "receive_rejected"))).toBe(true));
    const received = report.mock.calls.find((call) => call[2].some((event) => event.type === "receive_rejected")!)!;
    expect(received[0].operation).toBe("receiving");
    expect(received[0].sessionId).toBe(received[1]);
    expect(received[2].find((event) => event.type === "receive_rejected")).toMatchObject({ stage: "persistence", errorCode: "firestore/permission-denied", attempt: 1 });
    expect(JSON.stringify(received[2])).not.toMatch(/permission denied|Missing or insufficient permissions/i);
    report.mockRestore();
  });

  it("does not move an edited cost to another line when the preceding row is removed", () => {
    const value = purchase();
    value.lines.push({ lineId: "second", productId: "", name: "Segunda", quantity: 1, unitCost: 7 });
    open(value);
    fireEvent.change(screen.getAllByLabelText("Costo por pieza")[1], { target: { value: "7.05" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Quitar línea" })[0]);
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("7.05");
  });

  it("locks product lookup and costs for a received purchase", () => {
    open({ ...purchase(), status: "received" });
    expect(screen.getByRole("combobox", { name: "Producto en Store OS" })).toBeDisabled();
    expect(screen.getByLabelText("Costo por pieza")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Guardar borrador" })).not.toBeInTheDocument();
  });

  it("keeps product creation reachable above results even when nothing matches", () => {
    open();
    fireEvent.change(screen.getByRole("combobox", { name: "Producto en Store OS" }), { target: { value: "Nueva pieza" } });
    const create = screen.getByRole("button", { name: "+ Crear nuevo producto" });
    expect(create).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("No hay coincidencias");
    expect(screen.queryByRole("button", { name: "Crear 1 producto" })).not.toBeInTheDocument();
  });

  it("keeps the new product form open after a failed save so the operator can retry", async () => {
    upsertProduct.mockRejectedValueOnce(new Error("offline"));
    open();
    fireEvent.change(screen.getByRole("combobox", { name: "Producto en Store OS" }), { target: { value: "Nueva pieza" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Crear nuevo producto" }));
    fireEvent.click(screen.getByRole("button", { name: "Crear producto" }));
    await waitFor(() => expect(upsertProduct).toHaveBeenCalledOnce());
    const productDialog = screen.getByRole("dialog", { name: "Nuevo producto" });
    await waitFor(() => expect(within(productDialog).getByRole("alert")).toHaveTextContent("No se pudo crear el producto. Revisa tu conexión e intenta de nuevo."));
    expect(screen.getByRole("dialog", { name: "Nuevo producto" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Crear producto" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nuevo producto" })).not.toBeInTheDocument());
    expect(upsertProduct).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("16.45");
  });

  it("opens historical ticket PDFs and preserves their line associations when saving", async () => {
    const paths = ["purchases/olivia/pdf-a.pdf", "purchases/olivia/pdf-b.pdf"];
    const value: Purchase = {
      ...purchase(), origin: "pdf", subtotal: 35, totalConfirmed: 35,
      tickets: [
        { id: "a", folio: "PDF-A", totalConfirmed: 20, documentPath: paths[0], documentFingerprint: "a".repeat(64) },
        { id: "b", folio: "PDF-B", totalConfirmed: 15, documentPath: paths[1], documentFingerprint: "b".repeat(64) },
      ],
      lines: [
        { lineId: "first", ticketId: "a", productId: "", name: "Primero", quantity: 2, unitCost: 10 },
        { lineId: "second", ticketId: "b", productId: "", name: "Segundo", quantity: 3, unitCost: 5 },
      ],
    };
    const view = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      open(value);
      fireEvent.click(screen.getByRole("button", { name: "Ver documento original" }));
      fireEvent.click(screen.getByRole("tab", { name: /#PDF-B/ }));
      fireEvent.click(screen.getByRole("button", { name: "Ver documento original" }));
      expect(openPurchasePdf.mock.calls).toEqual(paths.map((path) => [path]));
      await waitFor(() => expect(view).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
      await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
      const saved = upsertPurchase.mock.calls[0][0] as Purchase;
      expect(saved.lines.map((line) => [line.name, line.ticketId])).toEqual([["Primero", "a"], ["Segundo", "b"]]);
      expect(saved.tickets).toMatchObject(value.tickets!);
      expect(saved.totalConfirmed).toBe(35);
    } finally {
      view.mockRestore();
    }
  });

  it("interprets each supplier ticket independently without overwriting the others", async () => {
    const value: Purchase = {
      ...purchase(), totalConfirmed: 70,
      tickets: [{ id: "a", folio: "A", totalConfirmed: 40 }, { id: "b", folio: "B", totalConfirmed: 30 }],
      lines: [
        { lineId: "a-line", ticketId: "a", productId: "ring", name: "A", quantity: 2, unitCost: 0, sourceAmount: 20, sourceAmountType: "unknown" },
        { lineId: "b-line", ticketId: "b", productId: "ring", name: "B", quantity: 3, unitCost: 0, sourceAmount: 30, sourceAmountType: "unknown" },
      ],
    };
    open(value);
    fireEvent.click(screen.getByRole("button", { name: "Unitarios" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    const first = upsertPurchase.mock.calls[0][0] as Purchase;
    expect(first.lines[0]).toMatchObject({ unitCost: 20, sourceAmountType: "unit" });
    expect(first.lines[1]).toMatchObject({ unitCost: 0, sourceAmountType: "unknown" });
    fireEvent.click(screen.getByRole("tab", { name: /#B/ }));
    fireEvent.click(screen.getByRole("button", { name: "Total por línea" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(2));
    expect(upsertPurchase.mock.calls[1][0].lines[0].unitCost).toBe(20);
    expect(upsertPurchase.mock.calls[1][0].lines[1]).toMatchObject({ unitCost: 10, sourceAmountType: "line" });
  });
});

describe("ticket capture and journey review (#206)", () => {
  const journey = (): Purchase => ({
    ...purchase(), totalConfirmed: 30,
    tickets: [{ id: "a", folio: "A", totalConfirmed: 10 }, { id: "b", folio: "B", totalConfirmed: 20 }],
    lines: [
      { lineId: "a1", ticketId: "a", productId: "ring", name: "Pieza A", quantity: 1, unitCost: 10 },
      { lineId: "b1", ticketId: "b", productId: "ring", name: "Pieza B", quantity: 2, unitCost: 10 },
    ],
  });

  it("captures only the active ticket, preserves its money text and saves every ticket", async () => {
    open(journey());
    expect(screen.getAllByLabelText("Producto del ticket", { exact: true })).toHaveLength(1);
    expect(screen.getByLabelText("Producto del ticket", { exact: true })).toHaveValue("Pieza A");
    expect(screen.queryByLabelText("Ticket de esta línea")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "10." } });
    fireEvent.click(screen.getByRole("tab", { name: /#B/ }));
    expect(screen.getByLabelText("Producto del ticket", { exact: true })).toHaveValue("Pieza B");
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar línea" }));
    fireEvent.click(screen.getByRole("tab", { name: /#A/ }));
    expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveValue("10.");
    expect(screen.getAllByLabelText("Producto del ticket", { exact: true })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines.map((line: { ticketId: string }) => line.ticketId)).toEqual(["a", "b", "b"]);
  });

  it("preserves invalid ticket text across tabs and takes review errors to the exact field", async () => {
    open(journey());
    fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("tab", { name: /#B/ }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    expect(upsertPurchase).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Resumen de tickets" })).toHaveFocus();
    const fix = screen.getByRole("button", { name: /#A.*Total pagado/ });
    fireEvent.click(fix);
    await waitFor(() => expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveFocus());
    expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveValue("");
    expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
  });

  it("separates global filters from capture and does not show a blank PDF amount column", () => {
    open(journey());
    expect(screen.queryByText("Importe", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Todas (2)" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByText("Revisar productos (2 renglones)", { exact: true }));
    expect(screen.getByRole("button", { name: "Todas (2)" })).toBeVisible();
    expect(screen.getAllByLabelText("Producto del ticket", { exact: true })).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Resumen de tickets" })).toHaveTextContent("#A");
    expect(screen.getByRole("region", { name: "Resumen de tickets" })).toHaveTextContent("#B");
  });

  it("does not announce a saved draft until persistence resolves, and retains data after rejection", async () => {
    let reject!: (error: Error) => void;
    upsertPurchase.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    open(journey());
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    expect(screen.queryByText("Borrador guardado.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Guardando…" })).toBeDisabled();
    reject(new Error("offline"));
    await waitFor(() => expect(screen.getByText("No se pudo guardar la compra. Revisa tu conexión e intenta de nuevo.")).toBeVisible());
    expect(screen.getByLabelText("Producto del ticket", { exact: true })).toHaveValue("Pieza A");
  });
});

it("capturing a new ticket preserves invalid text in the previous ticket", async () => {
  open();
  fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "+ Agregar ticket" }));
  fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "15" } });
  expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveValue("15");
  fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
  expect(upsertPurchase).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Ticket 1.*Total pagado: escribe/ }));
  await waitFor(() => expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveFocus());
  expect(screen.getByLabelText("Total pagado", { exact: true })).toHaveValue("");
});

it("#356 bulk creation initializes slug and a tracked zero shelf like the mini form", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar línea" }));
    fireEvent.click(screen.getByRole("button", { name: "Crear 2 productos" }));
    await waitFor(() => expect(createDraftProductsForPurchase).toHaveBeenCalledTimes(1));
    const batch = createDraftProductsForPurchase.mock.calls[0][0] as Array<{ slug?: string; quantityOnHand?: number; sku?: string }>;
    expect(batch).toHaveLength(2);
    for (const created of batch) {
      // Same initialization the mini form got in 1.15.1: public route + tracked
      // zero shelf — never a blank-inventory ficha.
      expect(typeof created.slug).toBe("string");
      expect(created.slug!.length).toBeGreaterThan(0);
      expect(created.quantityOnHand).toBe(0);
      expect(created.sku).toBeTruthy();
    }
  });

it("does not let bulk product creation persist an invalid amount hidden in another ticket", () => {
  open();
  fireEvent.change(screen.getByLabelText("Total pagado", { exact: true }), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "+ Agregar ticket" }));
  fireEvent.click(screen.getByRole("button", { name: "+ Agregar línea" }));
  fireEvent.click(screen.getByRole("button", { name: "+ Agregar línea" }));
  expect(screen.getByRole("button", { name: "Crear 2 productos" })).toBeDisabled();
});

it("locks adding and removing trip expenses while a draft save is pending", async () => {
  let finish!: () => void;
  upsertPurchase.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  open({ ...purchase(), sourcingExpenses: [{ id: "transport", category: "sourcing_transport", amount: 44 }] });
  fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
  fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
  expect(screen.getByRole("button", { name: "+ Agregar gasto" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^Quitar$/ })).toBeDisabled();
  finish();
  await waitFor(() => expect(screen.getByRole("button", { name: "+ Agregar gasto" })).not.toBeDisabled());
  expect(upsertPurchase.mock.calls[0][0].sourcingExpenses).toEqual([{ id: "transport", category: "sourcing_transport", amount: 44 }]);
});

it("does not replace an invalid captured cost with zero through individual product creation", async () => {
  open();
  fireEvent.change(screen.getByLabelText("Costo por pieza"), { target: { value: "" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Producto en Store OS" }), { target: { value: "Nueva pieza" } });
  fireEvent.click(screen.getByRole("button", { name: "+ Crear nuevo producto" }));
  expect(screen.queryByRole("dialog", { name: "Nuevo producto" })).not.toBeInTheDocument();
  expect(upsertProduct).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByLabelText("Costo por pieza")).toHaveFocus());
  expect(screen.getByLabelText("Costo por pieza")).toHaveValue("");
  fireEvent.change(screen.getByLabelText("Costo por pieza"), { target: { value: "16.45" } });
  fireEvent.focus(screen.getByRole("combobox", { name: "Producto en Store OS" }));
  fireEvent.click(screen.getByRole("button", { name: "+ Crear nuevo producto" }));
  expect(screen.getByRole("dialog", { name: "Nuevo producto" })).toBeVisible();
  expect(screen.getByLabelText("Costo", { exact: true })).toHaveValue("16.45");
});

describe("ticket code preservation (PO report in #206)", () => {
  const ticketPurchase = (): Purchase => ({
    ...purchase(),
    lines: [{ lineId: "line", productId: "", name: "123-ABC", quantity: 2, unitCost: 80 }],
    subtotal: 160, totalConfirmed: 160,
  });

  it("keeps the ticket code when linking an existing product with a different name and cost", async () => {
    open(ticketPurchase());
    const search = screen.getByRole("combobox", { name: "Producto en Store OS" });
    fireEvent.change(search, { target: { value: "Anillo" } });
    fireEvent.click(screen.getByRole("option", { name: /Anillo/ }));
    expect(screen.getByLabelText("Producto del ticket")).toHaveValue("123-ABC");
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("80");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "ring", name: "123-ABC", unitCost: 80 });
  });

  it.each([false, true])("creates a complete product without overwriting the ticket when publishing is %s", async (publish) => {
    open(ticketPurchase());
    fireEvent.focus(screen.getByRole("combobox", { name: "Producto en Store OS" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Crear nuevo producto" }));
    const sheet = screen.getByRole("dialog", { name: "Nuevo producto" });
    expect(screen.getByLabelText("Nombre")).toHaveValue("123-ABC"); // prefill from the line
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Aretes Dorados" } });
    fireEvent.change(screen.getByLabelText("Costo", { exact: true }), { target: { value: "120" } });
    if (publish) fireEvent.click(within(sheet).getByRole("checkbox", { name: /^Publicar en el catálogo/ }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Crear producto" }));
    await waitFor(() => expect(upsertProduct).toHaveBeenCalledOnce());
    expect(upsertProduct.mock.calls[0][0]).toMatchObject({
      name: "Aretes Dorados", slug: "aretes-dorados", quantityOnHand: 0,
      status: publish ? "published" : "draft", isPublic: publish,
    });
    expect(screen.getByLabelText("Producto del ticket")).toHaveValue("123-ABC");
    expect(screen.getByLabelText("Costo por pieza")).toHaveValue("80");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ name: "123-ABC", unitCost: 80 });
    expect(upsertPurchase.mock.calls[0][0].lines[0].productId).toBeTruthy();
  });

  it("keeps an explicitly edited commercial name after linking and saving the new product", async () => {
    open(ticketPurchase());
    const commercialName = "Aretes Órbita azul";
    fireEvent.change(screen.getByLabelText("Producto del ticket"), { target: { value: commercialName } });
    fireEvent.focus(screen.getByRole("combobox", { name: "Producto en Store OS" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Crear nuevo producto" }));
    const sheet = screen.getByRole("dialog", { name: "Nuevo producto" });
    expect(within(sheet).getByLabelText("Nombre")).toHaveValue(commercialName);
    fireEvent.click(within(sheet).getByRole("button", { name: "Crear producto" }));
    await waitFor(() => expect(upsertProduct).toHaveBeenCalledOnce());

    expect(screen.getByLabelText("Producto del ticket")).toHaveValue(commercialName);
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ name: commercialName, unitCost: 80 });
    expect(upsertPurchase.mock.calls[0][0].lines[0].productId).toBeTruthy();
  });

  it("prefills the ticket field from the product only when the line has no text", async () => {
    const value = ticketPurchase();
    value.lines[0] = { ...value.lines[0], name: "" };
    open(value);
    const search = screen.getByRole("combobox", { name: "Producto en Store OS" });
    fireEvent.change(search, { target: { value: "Anillo" } });
    fireEvent.click(screen.getByRole("option", { name: /Anillo/ }));
    expect(screen.getByLabelText("Producto del ticket")).toHaveValue("Anillo");
  });

  it("unlinking keeps the captured ticket text", async () => {
    open(ticketPurchase());
    const search = screen.getByRole("combobox", { name: "Producto en Store OS" });
    fireEvent.change(search, { target: { value: "Anillo" } });
    fireEvent.click(screen.getByRole("option", { name: /Anillo/ }));
    expect(screen.getByLabelText("Producto del ticket")).toHaveValue("123-ABC");
    fireEvent.change(search, { target: { value: "" } }); // clear → unlink
    expect(screen.getByLabelText("Producto del ticket")).toHaveValue("123-ABC");
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "", name: "123-ABC" });
  });
});

describe("#373 revisión de compras en el formulario", () => {
  it("un guardado rechazado por revisión vencida se explica en pantalla y el formulario sigue abierto", async () => {
    open();
    upsertPurchase.mockRejectedValueOnce(new StalePurchaseError());
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    expect(await screen.findByText("La compra cambió en otra pestaña o dispositivo. Vuelve a abrirla antes de guardar.")).toBeVisible();
    // Nada de éxito falso: el editor permanece con la captura.
    expect(screen.queryByText("Borrador guardado.")).toBeNull();
    expect(screen.getByRole("button", { name: "Guardar borrador" })).toBeEnabled();
  });

  it("el segundo guardado usa la revisión devuelta y viaja con el baseline de gastos", async () => {
    open();
    upsertPurchase.mockClear();
    upsertPurchase.mockResolvedValueOnce({ ...purchase(), revision: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][1]).toBeNull(); // carga inicial sin revisión
    expect(upsertPurchase.mock.calls[0][2]).toMatchObject({ id: "purchase" }); // baseline = lo cargado

    upsertPurchase.mockResolvedValueOnce({ ...purchase(), revision: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(2));
    expect(upsertPurchase.mock.calls[1][1]).toBe(1); // la revisión viva del primer guardado
    // waitFor (not findByText+toBeVisible): the toast's span can be replaced
    // between query and assertion — the retry holds the check to the LIVE one.
    // #550: el aviso vive 3.5 s (Toast.push) y se DESMONTA por temporizador.
    // findByText resolvía con el <span> justo cuando ese temporizador lo
    // desmontaba y el toBeVisible posterior leía una referencia separada del
    // documento («not in the document»). Presencia+visibilidad en UN solo
    // paso: si la lectura cae en el desmonte, waitFor reintenta la aserción
    // completa en vez de leer la referencia muerta.
    await waitFor(() => expect(screen.getByText("Borrador guardado.")).toBeVisible());
  });
});

describe("#373 r2 — baseline avanza con cada guardado (no duplica gastos)", () => {
  const e1 = { id: "e1", category: "sourcing_transport" as const, amount: 44 };

  function purchaseWithExpenses(): Purchase {
    return {
      id: "baseline-order", storeId: "olivia", date: "2026-11-14", status: "draft",
      lines: [{ lineId: "l0", ticketId: "t1", productId: "", name: "Pieza", quantity: 1, unitCost: 10 }],
      tickets: [{ id: "t1", supplierId: "sup1", supplierName: "Prov", totalConfirmed: 0 }],
      sourcingExpenses: [e1],
      subtotal: 0, totalConfirmed: 0, createdAt: "", updatedAt: "",
    };
  }

  it("editar un gasto y volver a guardar en la MISMA sesión no re-anexa el gasto como concurrente", async () => {
    open(purchaseWithExpenses());
    // Primer guardado: el doc ya tenía e1; el baseline de apertura también.
    upsertPurchase.mockResolvedValueOnce({ ...purchaseWithExpenses(), revision: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    // El baseline del PRIMER guardado incluye e1 (la prop de apertura).
    expect(upsertPurchase.mock.calls[0][2]).toMatchObject({ sourcingExpenses: [e1] });
    // Segundo guardado SIN cambios: el baseline debe seguir incluyendo e1
    // (avanzó con lo guardado), no tratarlo como asignación concurrente.
    upsertPurchase.mockResolvedValueOnce({ ...purchaseWithExpenses(), revision: 3 });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(2));
    const baseline2 = upsertPurchase.mock.calls[1][2];
    expect(baseline2).toMatchObject({ sourcingExpenses: [e1] });
  });

  it("agregar un gasto, guardar y volver a guardar tampoco duplica", async () => {
    open({ ...purchaseWithExpenses(), sourcingExpenses: [] });
    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar gasto" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "44" } });
    const saved1 = { ...purchaseWithExpenses(), revision: 2 };
    upsertPurchase.mockResolvedValueOnce(saved1);
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledOnce());
    upsertPurchase.mockResolvedValueOnce({ ...saved1, revision: 3 });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(2));
    const baseline2 = upsertPurchase.mock.calls[1][2];
    // El baseline avanzó: el gasto guardado ya es «conocido», no concurrente.
    expect(baseline2).toMatchObject({ sourcingExpenses: [e1] });
  });
});


describe("#279 QA (MAYOR-2/3) — forma de pago honesta y clasificable", () => {
  function receivedPurchase(): Purchase {
    return {
      ...purchase(),
      status: "received",
      receivedAt: "2026-11-01T12:00:00Z",
      costingMethod: "latest_purchase",
      tickets: [{ id: "ticket:purchase", totalConfirmed: 65.8 }],
      lines: [{ lineId: "line", ticketId: "ticket:purchase", productId: "ring", name: "Pieza del ticket", quantity: 4, unitCost: 16.45 }],
      costAllocations: [{ lineId: "line", merchandiseCents: 6580, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 6580 }],
    };
  }

  it("al crear, el default contextual queda seleccionado (lo mostrado se guarda)", () => {
    state.purchases = [{ ...purchase(), id: "prev", paymentMethod: "cash", date: "2026-11-10" } as Purchase];
    open();
    const select = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    expect(select.value).toBe("cash");
    state.purchases = [];
  });

  it("una compra RECIBIDA sin clasificar se clasifica desde su ficha", async () => {
    classifyPurchasePayment.mockClear();
    open(receivedPurchase());
    const select = screen.getByLabelText(/Forma de pago/) as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "credit_card" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar forma de pago" }));
    await waitFor(() => expect(classifyPurchasePayment).toHaveBeenCalledTimes(1));
    expect(classifyPurchasePayment.mock.calls[0][1]).toMatchObject({ paymentMethod: "credit_card", ticketPaymentMethods: { "ticket:purchase": "credit_card" } });
    expect(await screen.findByText("Forma de pago guardada.")).toBeTruthy();
  });
});

describe("#461 talla comprada — combinación exacta en compras", () => {
  const sizedDesign = {
    id: "sol", storeId: "olivia", name: "Anillo Sol", cost: 100, createdAt: "", updatedAt: "",
    variants: [
      {
        id: "v_gold", color: "Dorado", skuSuffix: "D", sku: "SOL-D", photos: [], createdAt: "", updatedAt: "",
        sizes: [
          { id: "s6", size: "6", skuSuffix: "6", sku: "SOL-D-6", cost: 110, quantityOnHand: 2, createdAt: "", updatedAt: "" },
          { id: "s7", size: "7", skuSuffix: "7", sku: "SOL-D-7", cost: 111, quantityOnHand: 1, createdAt: "", updatedAt: "" },
        ],
      },
      { id: "v_silver", color: "Plateado", skuSuffix: "P", sku: "SOL-P", cost: 90, quantityOnHand: 1, photos: [], createdAt: "", updatedAt: "" },
    ],
  };

  beforeEach(() => { state.products.push(sizedDesign as never); });
  afterEach(() => { state.products.splice(state.products.indexOf(sizedDesign as never), 1); });

  const openSized = () => {
    open({
      ...purchase(),
      tickets: [{ id: "a", folio: "A", totalConfirmed: 200 }],
      lines: [{ lineId: "line", ticketId: "a", productId: "sol", name: "Anillo Sol", quantity: 2, unitCost: 100, matchStatus: "matched" }],
    });
  };

  it("una compra recuperada sin selección muestra estado vacío y recibe la combinación exacta", async () => {
    openSized();
    const color = screen.getByLabelText("Color comprado", { exact: false }) as HTMLSelectElement;
    expect(color.value).toBe("");
    expect(within(color).getByRole("option", { name: "Elige un color" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
    fireEvent.change(color, { target: { value: "v_gold" } });
    const talla = screen.getByLabelText("Talla comprada", { exact: false }) as HTMLSelectElement;
    expect(talla.value).toBe("");
    expect(within(talla).getByRole("option", { name: "Elige una talla" })).toBeInTheDocument();
    expect(within(talla as HTMLElement).queryByRole("option", { name: "8" })).toBeNull(); // Plateado · 8 no existe
    fireEvent.change(talla, { target: { value: "s7" } });
    fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ variantId: "v_gold", variantSizeId: "s7" });
    expect(receivePurchase.mock.calls[0][0].lines[0]).toMatchObject({ variantId: "v_gold", variantSizeId: "s7" });
  });

  it("cambiar de color limpia la talla (la talla pertenece al color elegido)", async () => {
    openSized();
    fireEvent.change(screen.getByLabelText("Color comprado", { exact: false }), { target: { value: "v_gold" } });
    fireEvent.change(screen.getByLabelText("Talla comprada", { exact: false }), { target: { value: "s6" } });
    fireEvent.change(screen.getByLabelText("Color comprado", { exact: false }), { target: { value: "v_silver" } });
    expect(screen.queryByLabelText("Talla comprada", { exact: false })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalledOnce());
    expect(upsertPurchase.mock.calls[0][0].lines[0]).toMatchObject({ variantId: "v_silver", variantSizeId: undefined });
    expect(receivePurchase.mock.calls[0][0].lines[0]).toMatchObject({ variantId: "v_silver", variantSizeId: undefined });
  });

  it("dos tickets exigen corregir cada color y reciben las variantes registradas", async () => {
    open({
      ...purchase(),
      tickets: [{ id: "a", folio: "A", totalConfirmed: 100 }, { id: "b", folio: "B", totalConfirmed: 200 }],
      lines: [
        { lineId: "line-a", ticketId: "a", productId: "sol", name: "Anillo A", quantity: 1, unitCost: 100 },
        { lineId: "line-b", ticketId: "b", productId: "sol", name: "Anillo B", quantity: 2, unitCost: 100 },
      ],
      subtotal: 300,
      totalConfirmed: 300,
    });
    expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Color comprado", { exact: false }), { target: { value: "v_silver" } });
    fireEvent.click(screen.getByRole("tab", { name: /#B/ }));
    const hiddenTicketColor = screen.getByLabelText("Color comprado", { exact: false }) as HTMLSelectElement;
    expect(hiddenTicketColor.value).toBe("");
    expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
    fireEvent.change(hiddenTicketColor, { target: { value: "v_silver" } });
    fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalledOnce());
    expect(receivePurchase.mock.calls[0][0].lines.map((line: Purchase["lines"][number]) => [line.ticketId, line.variantId]))
      .toEqual([["a", "v_silver"], ["b", "v_silver"]]);
  });
});

describe("#785 selector de color para producto de una sola variante", () => {
  it("no muestra el primer color como elegido y permite recibir tras confirmarlo", async () => {
    const singleColor = {
      id: "single", storeId: "olivia", name: "Pulsera simple", cost: 40, createdAt: "", updatedAt: "",
      variants: [{ id: "silver-only", color: "Silver", sku: "PUL-S", cost: 40, quantityOnHand: 0, photos: [], createdAt: "", updatedAt: "" }],
    };
    state.products.push(singleColor as never);
    try {
      open({
        ...purchase(),
        lines: [{ lineId: "single-line", productId: "single", name: "Pulsera simple", quantity: 4, unitCost: 16.45 }],
      });
      const color = screen.getByLabelText("Color comprado", { exact: false }) as HTMLSelectElement;
      expect(color.value).toBe("");
      expect(within(color).getByRole("option", { name: "Elige un color" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
      fireEvent.change(color, { target: { value: "silver-only" } });
      fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
      await waitFor(() => expect(receivePurchase).toHaveBeenCalledOnce());
      expect(receivePurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "single", variantId: "silver-only" });
    } finally {
      state.products.splice(state.products.indexOf(singleColor as never), 1);
    }
  });
});

describe("#790 variante obsoleta tras desactivar venta por color", () => {
  it("explica cómo corregirla y bloquea la recepción hasta revincular el producto", async () => {
    const value = purchase();
    value.lines[0] = { ...value.lines[0], productId: "ring", variantId: "color-retired", name: "Anillo" } as never;
    open(value);

    fireEvent.click(screen.getByRole("tab", { name: "Revisión general" }));
    expect(screen.getByText(/Anillo: el producto ya no se vende por color/)).toBeVisible();
    expect(screen.getByText(/Vuelve a vincular el producto/)).toBeVisible();
    expect(screen.queryByText("Completo")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
    expect(receivePurchase).not.toHaveBeenCalled();

    const productSearch = screen.getByRole("combobox", { name: "Producto en Store OS" });
    fireEvent.focus(productSearch);
    fireEvent.change(productSearch, { target: { value: "Anillo" } });
    fireEvent.click(screen.getByRole("option", { name: /Anillo/ }));
    expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalledOnce());
    expect(receivePurchase.mock.calls[0][0].lines[0]).toMatchObject({ productId: "ring", variantId: undefined });
  });
});

describe("#558 — forma de pago por ticket de surtido", () => {
  function multiTicketPurchase(): Purchase {
    return {
      ...purchase(),
      tickets: [
        { id: "tk1", totalConfirmed: 180 },
        { id: "tk2", totalConfirmed: 450 },
      ],
      lines: [
        { lineId: "l1", ticketId: "tk1", productId: "ring", name: "Pieza uno", quantity: 2, unitCost: 90 },
        { lineId: "l2", ticketId: "tk2", productId: "ring", name: "Pieza dos", quantity: 3, unitCost: 150 },
      ],
      subtotal: 630, totalConfirmed: 630,
    };
  }

  it("cada ticket captura su forma de pago y la conserva al cambiar de ticket; el guardado clasifica por ticket", async () => {
    upsertPurchase.mockResolvedValueOnce(undefined);
    open(multiTicketPurchase());
    const select = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "cash" } });
    // Cambia al segundo ticket: la primera selección permanece.
    fireEvent.click(screen.getByRole("tab", { name: /Ticket 2/ }));
    const second = screen.getByLabelText("Forma de pago") as HTMLSelectElement;
    fireEvent.change(second, { target: { value: "credit_card" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(1));
    const saved = upsertPurchase.mock.calls[0][0] as Purchase;
    expect(saved.tickets?.map((ticket) => ticket.paymentMethod)).toEqual(["cash", "credit_card"]);
    // Métodos mixtos: el nivel compra no afirma una sola forma.
    expect(saved.paymentMethod).toBeUndefined();
  });

  it("todos los tickets con la misma forma espejan el nivel de compra (compatibilidad con sugerencia)", async () => {
    upsertPurchase.mockResolvedValueOnce(undefined);
    open(multiTicketPurchase());
    fireEvent.change(screen.getByLabelText("Forma de pago"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("tab", { name: /Ticket 2/ }));
    fireEvent.change(screen.getByLabelText("Forma de pago"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));
    await waitFor(() => expect(upsertPurchase).toHaveBeenCalledTimes(1));
    const saved = upsertPurchase.mock.calls[0][0] as Purchase;
    expect(saved.tickets?.every((ticket) => ticket.paymentMethod === "cash")).toBe(true);
    expect(saved.paymentMethod).toBe("cash");
  });

  it("la revisión muestra la forma de cada ticket y nombra la pendiente", () => {
    open(multiTicketPurchase());
    fireEvent.change(screen.getByLabelText("Forma de pago"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Revisar toda la compra" }));
    expect(screen.getAllByText("Efectivo").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Pendiente de clasificar").length).toBeGreaterThanOrEqual(1);
  });

  it("una compra RECIBIDA corrige la clasificación por ticket sin tocar el inventario", async () => {
    classifyPurchasePayment.mockClear().mockResolvedValueOnce({ ...purchase(), revision: 2 });
    const received = {
      ...multiTicketPurchase(),
      status: "received" as const,
      receivedAt: "2026-11-01T12:00:00Z",
      costingMethod: "latest_purchase" as const,
      costAllocations: [
        { lineId: "l1", merchandiseCents: 18000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, totalCents: 18000 },
        { lineId: "l2", merchandiseCents: 45000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, totalCents: 45000 },
      ],
    };
    open(received);
    fireEvent.change(screen.getByLabelText(/Forma de pago/), { target: { value: "credit_card" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar forma de pago" }));
    await waitFor(() => expect(classifyPurchasePayment).toHaveBeenCalledTimes(1));
    const [argPurchase, classification] = classifyPurchasePayment.mock.calls[0];
    expect(argPurchase.status).toBe("received");
    // Overlay: sólo el ticket reclassificado; tk2 sin entrada sigue pendiente.
    expect(classification.ticketPaymentMethods).toEqual({ tk1: "credit_card" });
    expect(classification.paymentMethod).toBeUndefined(); // mixto: tk2 sigue pendiente
    expect(await screen.findByText("Forma de pago guardada.")).toBeTruthy();
    expect(receivePurchase).not.toHaveBeenCalled();
  });

  it("la compra histórica a nivel compra se identifica como tal en la ficha recibida", () => {
    const legacy = {
      ...purchase(),
      status: "received" as const,
      receivedAt: "2026-11-01T12:00:00Z",
      paymentMethod: "cash" as const,
      tickets: [{ id: "tk1", totalConfirmed: 65.8 }, { id: "tk2", totalConfirmed: 65.8 }],
    };
    open(legacy);
    expect(screen.getByText(/clasificada históricamente como Efectivo \(toda la compra\)/)).toBeTruthy();
  });

  it("un conflicto de revisión al corregir muestra el aviso y preserva la captura", async () => {
    classifyPurchasePayment.mockClear().mockRejectedValueOnce(new StalePurchaseError());
    const received = {
      ...multiTicketPurchase(),
      status: "received" as const,
      receivedAt: "2026-11-01T12:00:00Z",
      costingMethod: "latest_purchase" as const,
      costAllocations: [
        { lineId: "l1", merchandiseCents: 18000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, totalCents: 18000 },
        { lineId: "l2", merchandiseCents: 45000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, totalCents: 45000 },
      ],
    };
    open(received);
    fireEvent.change(screen.getByLabelText(/Forma de pago/), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar forma de pago" }));
    expect(await screen.findByText(/cambió en otra pestaña o dispositivo/i)).toBeTruthy();
    // La captura sobrevive: el selector conserva la elección hecha.
    expect((screen.getByLabelText(/Forma de pago/) as HTMLSelectElement).value).toBe("cash");
  });
});

describe("#651 anomalous cost alerts (never block the value)", () => {
  beforeEach(() => {
    state.purchases = [{
      id: "hist", storeId: "olivia", status: "received", date: "2026-11-01",
      lines: [{ lineId: "h1", ticketId: "t", productId: "ring", name: "Anillo", quantity: 5, unitCost: 32 }],
      createdAt: "", updatedAt: "",
    } as Purchase];
    (state.products[0] as { price?: number }).price = 9999;
  });

  function anomalous(): Purchase {
    return {
      ...purchase(),
      lines: [{ lineId: "line", ticketId: "ticket:purchase", productId: "ring", name: "Anillo", quantity: 10, unitCost: 3200 }],
      subtotal: 32000, totalConfirmed: 32000,
      tickets: [{ id: "ticket:purchase", totalConfirmed: 32000 }],
    };
  }

  it("alerts before receiving and preserves the exceptional value with a reason", async () => {
    open(anomalous());
    // Criterio 1: 10 unidades × 32 = 320 esperado; 3,200 por unidad dispara la alerta.
    expect(await screen.findByText(/orden de magnitud/)).toBeInTheDocument();
    expect(screen.getByText(/3,200/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Recibir mercancía/ }));
    expect(await screen.findByText(/Confirma el motivo de cada costo excepcional/)).toBeInTheDocument();
    expect(receivePurchase).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Motivo del costo excepcional"), { target: { value: "Lote premium del proveedor" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirmar costo excepcional/ }));
    fireEvent.click(screen.getByRole("button", { name: /Recibir mercancía/ }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalled());
    const saved = upsertPurchase.mock.calls[0][0] as Purchase;
    expect(saved.costAnomalyConfirmations?.line).toMatchObject({
      reason: "Lote premium del proveedor",
      unitCost: 3200,
      warnings: ["order_of_magnitude"],
      // B1 (FI-F3): la autorización de una cifra anómala lleva responsable.
      by: "operator-1",
    });
  });

  it("only confirms PENDING anomalies and never overwrites an existing reason (UX-2)", async () => {
    const withTwo = {
      ...anomalous(),
      lines: [
        { lineId: "line", ticketId: "ticket:purchase", productId: "ring", name: "Anillo", quantity: 10, unitCost: 3200 },
        { lineId: "line2", ticketId: "ticket:purchase", productId: "ring", name: "Anillo", quantity: 1, unitCost: 4000 },
      ],
      costAnomalyConfirmations: {
        line: { reason: "Lote anterior", at: "2026-12-01T00:00:00Z", unitCost: 3200, warnings: ["order_of_magnitude" as const], by: "operator-0" },
      },
      subtotal: 36000, totalConfirmed: 36000,
      tickets: [{ id: "ticket:purchase", totalConfirmed: 36000 }],
    };
    open(withTwo);
    fireEvent.click(screen.getByRole("button", { name: /Recibir mercancía/ }));
    expect(await screen.findByText(/Confirma el motivo de cada costo excepcional/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Motivo del costo excepcional"), { target: { value: "Escasez de proveedor" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirmar costo excepcional/ }));
    fireEvent.click(screen.getByRole("button", { name: /Recibir mercancía/ }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalled());
    const saved = upsertPurchase.mock.calls[0][0] as Purchase;
    // La confirmación previa queda intacta (sin sobrescribir su motivo/actor).
    expect(saved.costAnomalyConfirmations?.line).toMatchObject({ reason: "Lote anterior", by: "operator-0" });
    expect(saved.costAnomalyConfirmations?.line2).toMatchObject({ reason: "Escasez de proveedor", by: "operator-1" });
  });

  it("receives a normal cost without any anomaly prompt", async () => {
    open({ ...anomalous(), lines: [{ lineId: "line", ticketId: "ticket:purchase", productId: "ring", name: "Anillo", quantity: 10, unitCost: 32 }], subtotal: 320, totalConfirmed: 320, tickets: [{ id: "ticket:purchase", totalConfirmed: 320 }] });
    expect(screen.queryByText(/Costos excepcionales por confirmar/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Recibir mercancía/ }));
    await waitFor(() => expect(receivePurchase).toHaveBeenCalled());
  });
});
